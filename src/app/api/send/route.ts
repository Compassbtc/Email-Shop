import { NextRequest, NextResponse } from "next/server";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 1_000_000;
const RESEND_ENDPOINT = "https://api.resend.com/emails";
const TEST_RECIPIENT = "bidexbank@gmail.com";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type ResendResult = { id?: string; message?: string };

async function sendWithResend(apiKey: string, payload: Record<string, unknown>) {
  const response = await fetch(RESEND_ENDPOINT, {
    method: "POST",
    headers: {
      authorization: "Bearer " + apiKey,
      "content-type": "application/json",
      "cache-control": "no-store",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const raw = await response.text();
  let result: ResendResult = {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") result = parsed;
  } catch {}
  return { ok: response.ok, status: response.status, result };
}

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 3);
  if (blocked) return blocked;
  if (!(await isToolEnabled("sender"))) {
    return NextResponse.json({ error: "Email Sender is temporarily disabled." }, { status: 503 });
  }

  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json({ error: "Resend is not configured. Add RESEND_API_KEY as a Cloudflare Worker secret." }, { status: 503 });
  }

  try {
    const raw = await req.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_REQUEST_BYTES) {
      return NextResponse.json({ error: "Request is too large." }, { status: 413 });
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { return NextResponse.json({ error: "Invalid request body." }, { status: 400 }); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
    }
    const body = parsed as Record<string, unknown>;
    const fromEmail = typeof body.fromEmail === "string" ? body.fromEmail.trim().toLowerCase() : "";
    const fromName = typeof body.fromName === "string" ? body.fromName.trim().slice(0, 120) : "";
    if (!EMAIL_RE.test(fromEmail) || !fromEmail.endsWith("@bidexbank.com")) {
      return NextResponse.json({ error: "Use a sender address on your verified bidexbank.com domain." }, { status: 400 });
    }
    if (!fromName) return NextResponse.json({ error: "Enter a sender name." }, { status: 400 });
    const from = fromName.replace(/[<>\\r\\n]/g, "") + " <" + fromEmail + ">";

    if (body.mode === "test") {
      const sent = await sendWithResend(apiKey, {
        from,
        to: [TEST_RECIPIENT],
        subject: "EMAIL SHOP — Resend connection test",
        text: "Your EMAIL SHOP connection to Resend is working.",
      });
      if (!sent.ok) {
        return NextResponse.json({ error: sent.result.message || "Resend could not send the test email." }, { status: sent.status });
      }
      return NextResponse.json({ success: true, accepted: 1, failed: 0, id: sent.result.id });
    }

    if (body.mode !== "send") {
      return NextResponse.json({ error: "Unsupported send mode." }, { status: 400 });
    }
    if (body.consent !== true) {
      return NextResponse.json({ error: "Confirm that every recipient opted in and the message includes unsubscribe instructions." }, { status: 400 });
    }
    const recipients = Array.isArray(body.recipients)
      ? [...new Set(body.recipients.filter((value): value is string => typeof value === "string").map(value => value.trim().toLowerCase()).filter(value => EMAIL_RE.test(value)))]
      : [];
    if (!recipients.length) return NextResponse.json({ error: "Add valid recipient email addresses." }, { status: 400 });
    if (recipients.length > 100) return NextResponse.json({ error: "Send no more than 100 recipients per request." }, { status: 400 });
    const subject = typeof body.subject === "string" ? body.subject.trim().slice(0, 500) : "";
    const html = typeof body.html === "string" ? body.html : "";
    const text = typeof body.text === "string" ? body.text : "";
    if (!subject || (!html.trim() && !text.trim())) {
      return NextResponse.json({ error: "Enter a subject and an HTML or plain-text message." }, { status: 400 });
    }
    if (html.length > 200_000 || text.length > 200_000) {
      return NextResponse.json({ error: "Email content is too large." }, { status: 413 });
    }

    const results: { email: string; status: string; id?: string; error?: string }[] = [];
    for (let i = 0; i < recipients.length; i += 5) {
      const batch = recipients.slice(i, i + 5);
      const settled = await Promise.all(batch.map(async email => {
        const sent = await sendWithResend(apiKey, {
          from,
          to: [email],
          subject,
          ...(html ? { html } : {}),
          ...(text ? { text } : {}),
        });
        return { email, sent };
      }));
      for (const item of settled) {
        results.push(item.sent.ok
          ? { email: item.email, status: "accepted", id: item.sent.result.id }
          : { email: item.email, status: "failed", error: item.sent.result.message || "Resend rejected this message." });
      }
    }
    const accepted = results.filter(item => item.status === "accepted").length;
    const failed = results.length - accepted;
    await recordEvent("send", { recipients: recipients.length, accepted });
    return NextResponse.json({ success: failed === 0, accepted, failed, results });
  } catch {
    return NextResponse.json({ error: "The Resend email service could not be reached. Please try again shortly." }, { status: 502 });
  }
}
