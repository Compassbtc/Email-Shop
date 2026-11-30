import { NextRequest, NextResponse } from "next/server";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 1_000_000;

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 3);
  if (blocked) return blocked;
  if (!(await isToolEnabled("sender"))) {
    return NextResponse.json({ error: "Email Sender is temporarily disabled." }, { status: 503 });
  }

  const serviceUrl = process.env.SMTP_SERVICE_URL?.trim();
  const serviceToken = process.env.SMTP_SERVICE_TOKEN;
  if (!serviceUrl || !serviceToken) {
    return NextResponse.json({ error: "SMTP service is not configured yet." }, { status: 503 });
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

    const endpoint = new URL("/smtp", serviceUrl);
    if (endpoint.protocol !== "https:") {
      return NextResponse.json({ error: "SMTP service URL must use HTTPS." }, { status: 500 });
    }

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer " + serviceToken,
        "cache-control": "no-store",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
      redirect: "error",
    });
    const responseText = await response.text();
    let result: Record<string, unknown>;
    try {
      const parsed = JSON.parse(responseText);
      result = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { error: "SMTP service returned an invalid response." };
    } catch {
      result = { error: "SMTP service returned an invalid response." };
    }

    if (!response.ok) {
      return NextResponse.json({ error: typeof result.error === "string" ? result.error : "SMTP service request failed." }, { status: response.status });
    }
    if (body.mode === "send") {
      const accepted = Number(result.accepted || 0);
      await recordEvent("send", { recipients: Array.isArray(body.recipients) ? body.recipients.length : 0, accepted });
    }
    return NextResponse.json(result, { status: 200 });
  } catch {
    return NextResponse.json({ error: "The SMTP service could not be reached. Please try again shortly." }, { status: 502 });
  }
}
