import { NextRequest, NextResponse } from "next/server";
import { guard } from "@/lib/api";
import { isToolEnabled, recordEvent } from "@/lib/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function serviceFetch(path: string, method: string, body?: unknown) {
  const serviceUrl = process.env.SMTP_SERVICE_URL?.trim();
  const token = process.env.SMTP_SERVICE_TOKEN;
  if (!serviceUrl || !token) return NextResponse.json({ error: "SMTP service is not configured." }, { status: 503 });
  const endpoint = new URL(path, serviceUrl);
  if (endpoint.protocol !== "https:") return NextResponse.json({ error: "SMTP service URL must use HTTPS." }, { status: 500 });
  try {
    const response = await fetch(endpoint, {
      method,
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "cache-control": "no-store" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
      cache: "no-store",
    });
    const raw = await response.text();
    let data: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { error: "Invalid SMTP service response." };
    } catch { data = { error: "Invalid SMTP service response." }; }
    return NextResponse.json(data, { status: response.status, headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Background sender service could not be reached." }, { status: 502 });
  }
}

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 3);
  if (blocked) return blocked;
  if (!(await isToolEnabled("sender"))) return NextResponse.json({ error: "Email Sender is temporarily disabled." }, { status: 503 });
  try {
    const raw = await req.text();
    if (new TextEncoder().encode(raw).byteLength > 1_000_000) return NextResponse.json({ error: "Campaign request is too large." }, { status: 413 });
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Invalid campaign request." }, { status: 400 });
    const response = await serviceFetch("/jobs", "POST", body);
    if (response.ok) await recordEvent("sender_job_created", { recipients: Number((await response.clone().json()).total || 0) });
    return response;
  } catch {
    return NextResponse.json({ error: "Invalid campaign request." }, { status: 400 });
  }
}

export async function GET(req: NextRequest) {
  const blocked = await guard(req, 30);
  if (blocked) return blocked;
  const id = req.nextUrl.searchParams.get("jobId") || "";
  if (!/^[a-f0-9]{32}$/.test(id)) return NextResponse.json({ error: "A valid campaign ID is required." }, { status: 400 });
  return serviceFetch("/jobs?id=" + encodeURIComponent(id), "GET");
}

export async function PATCH(req: NextRequest) {
  const blocked = await guard(req, 10);
  if (blocked) return blocked;
  try {
    const body = await req.json();
    if (!body || typeof body.jobId !== "string" || !["pause", "resume", "cancel"].includes(body.action)) {
      return NextResponse.json({ error: "Provide a campaign ID and pause, resume or cancel action." }, { status: 400 });
    }
    return serviceFetch("/jobs", "PATCH", { jobId: body.jobId, action: body.action });
  } catch {
    return NextResponse.json({ error: "Invalid campaign control request." }, { status: 400 });
  }
}
