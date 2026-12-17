import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getRedis, isToolEnabled } from "@/lib/limits";
import { guard } from "@/lib/api";
import { encryptSenderPayload } from "@/lib/sender-crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PREFIX = "email-shop:sender:campaign:";
const TTL = 60 * 60 * 24 * 7;
const MAX_RECIPIENTS = 10000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function enqueuePending(queue: any, redis: any, campaignId: string, recipients: string[], maxPerHour: number) {
  const batchIntervalSeconds = Math.ceil((3600 * 100) / maxPerHour);
  const lastBatch = Math.floor(Math.max(0, recipients.length - 1) / 100);
  if (lastBatch * batchIntervalSeconds > 86400) throw new Error("This campaign is too large for the configured sending rate. Split it into smaller campaigns or choose a provider-approved higher rate.");
  let scheduledBatch = 0;
  for (let start = 0; start < recipients.length; start += 100) {
    const end = Math.min(start + 100, recipients.length);
    const statuses = await Promise.all(Array.from({ length: end - start }, (_, offset) =>
      redis.get(PREFIX + campaignId + ":recipient:" + (start + offset))
    ));
    const messages = statuses.flatMap((status: string | null, offset: number) =>
      status === "sent" || status === "failed" ? [] : [{ body: { campaignId, index: start + offset } }]
    );
    if (messages.length) {
      const delaySeconds = Math.max(1, scheduledBatch * batchIntervalSeconds);
      await queue.sendBatch(messages, { delaySeconds });
      scheduledBatch += 1;
    }
  }
}

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 120);
  if (blocked) return blocked;
  if (!(await isToolEnabled("sender"))) return NextResponse.json({ error: "Email Sender is temporarily disabled." }, { status: 503 });
  const redis = getRedis();
  if (!redis) return NextResponse.json({ error: "Background sender storage is not configured." }, { status: 503 });

  try {
    const body = await req.json();
    const context = getCloudflareContext();
    const env = context.env as any;
    const queue = env.SENDER_QUEUE;
    if (!queue) return NextResponse.json({ error: "Sender queue is not connected to this Worker yet." }, { status: 503 });
    const configuredRate = Number(env.SENDER_MAX_PER_HOUR || 10000);
    const maxPerHour = Number.isFinite(configuredRate) ? Math.max(1, Math.min(10000, Math.floor(configuredRate))) : 10000;

    if (body.action === "start") {
      if (body.consent !== true) return NextResponse.json({ error: "Confirm that every recipient has opted in and the message includes unsubscribe instructions." }, { status: 400 });
      if (!Array.isArray(body.recipients) || body.recipients.length < 1 || body.recipients.length > MAX_RECIPIENTS) return NextResponse.json({ error: "Submit between 1 and 10,000 recipients per campaign." }, { status: 400 });
      const recipients = [...new Set(body.recipients.map((value: unknown) => String(value).trim().toLowerCase()))];
      if (!recipients.length || recipients.some((email: string) => email.length > 254 || !EMAIL_RE.test(email))) return NextResponse.json({ error: "One or more recipient addresses are invalid." }, { status: 400 });
      const smtp = body.smtp && typeof body.smtp === "object" ? body.smtp : {};
      if (![465, 587].includes(Number(smtp.port)) || !smtp.host || !smtp.username || !smtp.password || !smtp.fromEmail || !EMAIL_RE.test(String(smtp.fromEmail))) return NextResponse.json({ error: "Complete valid SMTP settings before starting the campaign." }, { status: 400 });
      const subject = typeof body.subject === "string" ? body.subject.trim().slice(0, 180) : "";
      const html = typeof body.html === "string" ? body.html.slice(0, 50000) : "";
      const text = typeof body.text === "string" ? body.text.slice(0, 20000) : "";
      if (!subject || (!html.trim() && !text.trim())) return NextResponse.json({ error: "Add a subject and HTML or plain-text message." }, { status: 400 });
      const encryptionKey = String(env.SENDER_ENCRYPTION_KEY || "");
      if (!encryptionKey) return NextResponse.json({ error: "Sender encryption is not configured on the Worker." }, { status: 503 });
      const campaignId = crypto.randomUUID();
      const encryptedPayload = await encryptSenderPayload({ smtp, subject, html, text }, encryptionKey);
      const state = { id: campaignId, status: "queued", total: recipients.length, createdAt: Date.now(), updatedAt: Date.now(), encryptedPayload, recipients };
      await redis.set(PREFIX + campaignId, state, { ex: TTL });
      await redis.hset(PREFIX + campaignId + ":stats", { sent: 0, failed: 0 });
      try {
        await enqueuePending(queue, redis, campaignId, recipients, maxPerHour);
      } catch {
        await redis.set(PREFIX + campaignId, { ...state, status: "paused", error: "Queue publishing failed. Resume this campaign to retry.", updatedAt: Date.now() }, { ex: TTL });
        return NextResponse.json({ error: "The campaign was saved but could not be fully queued. Resume it from the sender status panel." }, { status: 503 });
      }
      return NextResponse.json({ campaignId, status: "queued", total: recipients.length, sent: 0, failed: 0, pending: recipients.length });
    }

    const campaignId = typeof body.campaignId === "string" ? body.campaignId : "";
    if (!/^[0-9a-f-]{36}$/i.test(campaignId)) return NextResponse.json({ error: "A valid campaign ID is required." }, { status: 400 });
    const key = PREFIX + campaignId;
    const state = await redis.get<any>(key);
    if (!state) return NextResponse.json({ error: "Campaign not found or expired." }, { status: 404 });
    const stats = await redis.hgetall<any>(key + ":stats") || {};
    const sent = Number(stats.sent || 0), failed = Number(stats.failed || 0);
    if (body.action === "status") {
      const complete = sent + failed >= state.total;
      if (complete && state.status !== "completed") await redis.set(key, { ...state, status: "completed", encryptedPayload: "", updatedAt: Date.now() }, { ex: TTL });
      return NextResponse.json({ campaignId, status: complete ? "completed" : state.status, total: state.total, sent, failed, pending: Math.max(0, state.total - sent - failed), updatedAt: state.updatedAt, error: state.error || "" });
    }
    if (body.action === "results") {
      const offset = Number.isInteger(body.offset) && body.offset >= 0 ? body.offset : 0;
      const limit = Math.min(100, Math.max(1, Number.isInteger(body.limit) ? body.limit : 100));
      const end = Math.min(state.total, offset + limit);
      const rows = await Promise.all(Array.from({ length: Math.max(0, end - offset) }, async (_, position) => {
        const index = offset + position;
        const status = await redis.get<string>(key + ":recipient:" + index);
        return { email: state.recipients[index], status: status || "pending" };
      }));
      return NextResponse.json({ campaignId, offset, limit, total: state.total, rows });
    }
    if (body.action === "pause") {
      if (["completed", "cancelled"].includes(state.status)) return NextResponse.json({ error: "This campaign cannot be paused." }, { status: 409 });
      await redis.set(key, { ...state, status: "paused", updatedAt: Date.now() }, { ex: TTL });
      return NextResponse.json({ campaignId, status: "paused" });
    }
    if (body.action === "cancel") {
      await redis.set(key, { ...state, status: "cancelled", encryptedPayload: "", updatedAt: Date.now() }, { ex: TTL });
      return NextResponse.json({ campaignId, status: "cancelled" });
    }
    if (body.action === "resume") {
      if (["completed", "cancelled"].includes(state.status)) return NextResponse.json({ error: "This campaign cannot be resumed." }, { status: 409 });
      await redis.set(key, { ...state, status: "queued", updatedAt: Date.now() }, { ex: TTL });
      await enqueuePending(queue, redis, campaignId, state.recipients, maxPerHour);
      return NextResponse.json({ campaignId, status: "queued" });
    }
    return NextResponse.json({ error: "Unsupported action." }, { status: 400 });
  } catch (error) {
    console.error("Background sender API error", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Background sender request failed." }, { status: 500 });
  }
}
