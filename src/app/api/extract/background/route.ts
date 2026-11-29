import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getRedis, isToolEnabled } from "@/lib/limits";
import { guard } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const KEY = "email-shop:extract:job:";
const MAX_URLS = 10000;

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

async function sendPageBatches(jobId: string, urls: string[], startIndex: number, queue: any) {
  const messages = [];
  for (let start = startIndex; start < urls.length; start += 5) {
    messages.push({ body: { jobId, mode: "pages", urls: urls.slice(start, start + 5), startIndex: start, authorized: true } });
  }
  for (let offset = 0; offset < messages.length; offset += 100) {
    await queue.sendBatch(messages.slice(offset, offset + 100));
  }
}

async function enqueueRemaining(jobId: string, state: any, queue: any) {
  const queuedState = { ...state, status: "queued", updatedAt: Date.now() };
  await getRedis()!.set(KEY + jobId, queuedState, { ex: 60 * 60 * 24 * 7 });
  await sendPageBatches(jobId, state.urls, state.nextIndex || 0, queue);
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
      if (body.authorized !== true) return NextResponse.json({ error: "Confirm that you own or are authorized to inspect every approved website domain." }, { status: 400 });
      if (!Array.isArray(body.approvedDomains) || body.approvedDomains.length < 1 || body.approvedDomains.length > 50 ||
          !body.approvedDomains.every((value: unknown) => typeof value === "string" && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(value))) {
        return NextResponse.json({ error: "Submit 1 to 50 valid approved domains." }, { status: 400 });
      }
      const approvedDomains = [...new Set(body.approvedDomains.map((value: string) => value.toLowerCase().replace(/^www\./, "")))];
      const keyword = typeof body.keyword === "string" ? body.keyword.trim().slice(0, 100) : "";
      const country = typeof body.country === "string" ? body.country.trim().slice(0, 80) : "";
      if (keyword.length < 2) return NextResponse.json({ error: "Enter a keyword with at least 2 characters." }, { status: 400 });
      const jobId = crypto.randomUUID();
      const state = { id: jobId, status: "queued", keyword, country, urls: [], approvedDomains, discoveryRemaining: approvedDomains.length, discoveredDomains: [], total: 0, nextIndex: 0, visited: 0, rows: [], errors: [], createdAt: Date.now(), updatedAt: Date.now(), authorized: true };
      await redis.set(KEY + jobId, state, { ex: 60 * 60 * 24 * 7 });
      try {
        for (const domain of approvedDomains) await queue.send({ jobId, mode: "discover", domain, keyword, country, authorized: true });
      } catch (error) {
        await redis.set(KEY + jobId, { ...state, status: "paused", error: "Queue publishing failed. Resume this job to retry.", updatedAt: Date.now() }, { ex: 60 * 60 * 24 * 7 });
        throw error;
      }
      return NextResponse.json({ jobId, status: "queued", total: 0, domains: approvedDomains.length });
    }

    if (body.action === "start-pages") {
      if (body.authorized !== true) return NextResponse.json({ error: "Confirm that you own or have explicit permission to inspect every approved website domain." }, { status: 400 });
      if (!Array.isArray(body.approvedDomains) || body.approvedDomains.length < 1 || body.approvedDomains.length > 50 ||
          !body.approvedDomains.every((value: unknown) => typeof value === "string" && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(value))) {
        return NextResponse.json({ error: "Submit 1 to 50 valid approved domains." }, { status: 400 });
      }
      if (!Array.isArray(body.urls) || body.urls.length < 1 || body.urls.length > MAX_URLS || !body.urls.every(validSubmittedUrl)) {
        return NextResponse.json({ error: "Submit up to 10,000 valid website URLs to resume." }, { status: 400 });
      }
      const approvedDomains = [...new Set(body.approvedDomains.map((value: string) => value.toLowerCase().replace(/^www\./, "")))];
      const urls = [...new Set((body.urls as string[]).filter((raw) => {
        try {
          const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
          return approvedDomains.some((domain) => host === domain || host.endsWith("." + domain));
        } catch { return false; }
      }))].slice(0, MAX_URLS);
      if (!urls.length) return NextResponse.json({ error: "None of the saved pages match your approved domains. Check the domain list." }, { status: 400 });
      const jobId = crypto.randomUUID();
      const state = { id: jobId, status: "queued", keyword: typeof body.keyword === "string" ? body.keyword.slice(0, 100) : "Resumed saved extraction", country: typeof body.country === "string" ? body.country.slice(0, 80) : "", urls, approvedDomains, discoveryRemaining: 0, discoveredDomains: approvedDomains, total: urls.length, nextIndex: 0, visited: 0, rows: Array.isArray(body.rows) ? body.rows.slice(0, 10000) : [], errors: [], createdAt: Date.now(), updatedAt: Date.now(), authorized: true };
      await redis.set(KEY + jobId, state, { ex: 60 * 60 * 24 * 7 });
      try {
        await sendPageBatches(jobId, urls, 0, queue);
      } catch (error) {
        await redis.set(KEY + jobId, { ...state, status: "paused", error: "Queue publishing failed. Resume this job to retry.", updatedAt: Date.now() }, { ex: 60 * 60 * 24 * 7 });
        throw error;
      }
      return NextResponse.json({ jobId, status: "queued", total: urls.length, approvedDomains });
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
      const discovered = new Set<string>(state.discoveredDomains || []);
      for (const domain of (state.approvedDomains || [])) {
        if (!discovered.has(domain)) await queue.send({ jobId, mode: "discover", domain, keyword: state.keyword, country: state.country, authorized: true });
      }
      return NextResponse.json({ jobId, status: "queued" });
    }
    return NextResponse.json({ error: "Unsupported action." }, { status: 400 });
  } catch (error) {
    console.error("Background extraction API error", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Background extraction request failed." }, { status: 500 });
  }
}
