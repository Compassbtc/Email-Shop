import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getRedis, isToolEnabled } from "@/lib/limits";
import { guard } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const KEY = "email-shop:extract:job:";
const MAX_URLS = 50;

function validSubmittedUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
      (!url.port || ["80", "443"].includes(url.port)) &&
      !["localhost"].includes(url.hostname.toLowerCase()) &&
      !url.hostname.toLowerCase().endsWith(".local") &&
      !url.hostname.toLowerCase().endsWith(".localhost");
  } catch { return false; }
}

async function enqueueRemaining(jobId: string, state: any, queue: any) {
  const queuedState = { ...state, status: "queued", updatedAt: Date.now() };
  await getRedis()!.set(KEY + jobId, queuedState, { ex: 60 * 60 * 24 * 7 });
  for (let start = state.nextIndex || 0; start < state.urls.length; start += 5) {
    await queue.send({ jobId, urls: state.urls.slice(start, start + 5), startIndex: start, authorized: true });
  }
}

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 30);
  if (blocked) return blocked;
  if (!(await isToolEnabled("extractor"))) return NextResponse.json({ error: "Email Extractor is temporarily disabled." }, { status: 503 });
  const redis = getRedis();
  if (!redis) return NextResponse.json({ error: "Background storage is not configured." }, { status: 503 });
  try {
    const body = await req.json();
    const context = getCloudflareContext();
    const queue = (context.env as any).EXTRACTION_QUEUE;
    if (!queue) return NextResponse.json({ error: "Extraction queue is not connected to this Worker yet." }, { status: 503 });

    if (body.action === "start") {
      if (body.authorized !== true) return NextResponse.json({ error: "Confirm that you own or are authorized to inspect every submitted website." }, { status: 400 });
      if (!Array.isArray(body.urls) || body.urls.length < 1 || body.urls.length > MAX_URLS || !body.urls.every(validSubmittedUrl)) {
        return NextResponse.json({ error: "Submit 1 to 50 complete HTTP/HTTPS website URLs. Keyword discovery is not supported in background mode." }, { status: 400 });
      }
      const urls = [...new Set(body.urls.map((url: string) => new URL(url).toString()))];
      const jobId = crypto.randomUUID();
      const state = { id: jobId, status: "queued", urls, total: urls.length, nextIndex: 0, visited: 0, rows: [], errors: [], createdAt: Date.now(), updatedAt: Date.now(), authorized: true };
      await redis.set(KEY + jobId, state, { ex: 60 * 60 * 24 * 7 });
      try { await enqueueRemaining(jobId, state, queue); }
      catch (error) {
        await redis.set(KEY + jobId, { ...state, status: "paused", error: "Queue publishing failed. Resume this job to retry.", updatedAt: Date.now() }, { ex: 60 * 60 * 24 * 7 });
        throw error;
      }
      return NextResponse.json({ jobId, status: "queued", total: urls.length });
    }

    const jobId = typeof body.jobId === "string" ? body.jobId : "";
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({ error: "A valid job ID is required." }, { status: 400 });
    const state = await redis.get<any>(KEY + jobId);
    if (!state) return NextResponse.json({ error: "Extraction job was not found or has expired." }, { status: 404 });

    if (body.action === "status") return NextResponse.json({ ...state, urls: undefined });
    if (body.action === "pause") {
      if (state.status === "completed" || state.status === "cancelled") return NextResponse.json({ error: "This job cannot be paused." }, { status: 409 });
      await redis.set(KEY + jobId, { ...state, status: "paused", updatedAt: Date.now() }, { ex: 60 * 60 * 24 * 7 });
      return NextResponse.json({ jobId, status: "paused" });
    }
    if (body.action === "cancel") {
      await redis.set(KEY + jobId, { ...state, status: "cancelled", updatedAt: Date.now() }, { ex: 60 * 60 * 24 * 7 });
      return NextResponse.json({ jobId, status: "cancelled" });
    }
    if (body.action === "resume") {
      if (state.status === "completed" || state.status === "cancelled") return NextResponse.json({ error: "This job cannot be resumed." }, { status: 409 });
      await enqueueRemaining(jobId, state, queue);
      return NextResponse.json({ jobId, status: "queued" });
    }
    return NextResponse.json({ error: "Unsupported action." }, { status: 400 });
  } catch (error) {
    console.error("Background extraction API error", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Background extraction request failed." }, { status: 500 });
  }
}
