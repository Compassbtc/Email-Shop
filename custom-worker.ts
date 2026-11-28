import { default as openNextHandler } from "./.open-next/worker.js";
import { Redis } from "@upstash/redis";
import { assertPublicHttpUrl } from "./src/lib/security";

type ExtractionQueueJob = { jobId: string; urls: string[]; startIndex: number; authorized: true };
type QueueMessage = { body: ExtractionQueueJob; ack(): void; retry(options?: { delaySeconds?: number }): void };
type QueueBatch = { queue: string; messages: QueueMessage[] };
interface Env {
  EXTRACTION_QUEUE: Queue<{
    jobId: string;
    urls: string[];
    startIndex: number;
    authorized: true;
  }>;
  UPSTASH_REDIS_REST_URL: string;
  UPSTASH_REDIS_REST_TOKEN: string;
}
type ExtractedRow = { email: string; website: string; business: string };
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const EXCLUDED = new Set(["gmail.com","googlemail.com","outlook.com","outlook.co.uk","hotmail.com","hotmail.co.uk","live.com","live.co.uk","msn.com"]);
const MAX_PAGE_BYTES = 450_000;

async function inspectUrl(rawUrl: string) {
  const url = await assertPublicHttpUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "manual",
      headers: { "User-Agent": "EMAIL-SHOP/1.0 (authorized website inspection)", "Accept": "text/html,text/plain" },
    });
    if (response.status >= 300 && response.status < 400) throw new Error("Redirect blocked; submit the final URL.");
    if (!response.ok) throw new Error("Website returned HTTP " + response.status);
    const type = response.headers.get("content-type") || "";
    if (!type.includes("text/html") && !type.includes("text/plain")) throw new Error("Only public HTML/text pages are supported.");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty response.");
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_PAGE_BYTES) { await reader.cancel(); throw new Error("Page exceeds 450 KB."); }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const html = new TextDecoder().decode(bytes).replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
    const emails = [...new Set((html.match(EMAIL_RE) || []).map((value) => value.toLowerCase()))]
      .filter((email) => !EXCLUDED.has(email.split("@")[1] || ""));
    return { rows: emails.map((email) => ({ email, website: url.origin, business: url.hostname })), url: url.toString() };
  } finally {
    clearTimeout(timer);
  }
}

export default {
  fetch: openNextHandler.fetch,
  async queue(batch: QueueBatch, env: Env) {
    if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) throw new Error("Background extraction storage is not configured.");
    const redis = new Redis({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN });
    if (batch.queue === "email-shop-extraction-dlq") {
      for (const message of batch.messages) {
        const failed = message.body;
        if (failed && typeof failed.jobId === "string") {
          const key = "email-shop:extract:job:" + failed.jobId;
          const state = await redis.get<any>(key);
          if (state && state.status !== "completed" && state.status !== "cancelled") {
            await redis.set(key, { ...state, status: "failed", error: "The background worker could not complete this batch after repeated retries.", updatedAt: Date.now() }, { ex: 60 * 60 * 24 * 7 });
          }
        }
        message.ack();
      }
      return;
    }
    for (const message of batch.messages) {
      const job = message.body;
      if (!job || job.authorized !== true || typeof job.jobId !== "string" || !Array.isArray(job.urls) || job.urls.length < 1 || job.urls.length > 5 || !Number.isInteger(job.startIndex)) {
        message.ack();
        continue;
      }
      const stateKey = "email-shop:extract:job:" + job.jobId;
      try {
        const state = await redis.get<any>(stateKey);
        if (!state || state.status === "cancelled" || state.status === "paused") { message.ack(); continue; }
        for (let i = 0; i < job.urls.length; i++) {
          const index = job.startIndex + i;
          const latest = await redis.get<any>(stateKey);
          if (!latest || latest.status === "cancelled" || latest.status === "paused") break;
          if (index < (latest.nextIndex || 0)) continue;
          try {
            const result = await inspectUrl(job.urls[i]);
            const checkpoint = await redis.get<any>(stateKey);
            if (!checkpoint) break;
            const rows = new Map<string, ExtractedRow>((checkpoint.rows || []).map((row: ExtractedRow) => [row.email, row]));
            for (const row of result.rows) if (!rows.has(row.email)) rows.set(row.email, row);
            await redis.set(stateKey, { ...checkpoint, rows: [...rows.values()], nextIndex: index + 1, visited: (checkpoint.visited || 0) + 1, status: checkpoint.status === "paused" || checkpoint.status === "cancelled" ? checkpoint.status : "queued", updatedAt: Date.now() }, { ex: 60 * 60 * 24 * 7 });
            if (checkpoint.status === "paused" || checkpoint.status === "cancelled") break;
          } catch (error) {
            const checkpoint = await redis.get<any>(stateKey);
            if (!checkpoint) break;
            const errors = [...(checkpoint.errors || []), { url: job.urls[i], message: error instanceof Error ? error.message : "Page could not be inspected." }];
            await redis.set(stateKey, { ...checkpoint, errors, nextIndex: index + 1, visited: (checkpoint.visited || 0) + 1, status: checkpoint.status === "paused" || checkpoint.status === "cancelled" ? checkpoint.status : "queued", updatedAt: Date.now() }, { ex: 60 * 60 * 24 * 7 });
            if (checkpoint.status === "paused" || checkpoint.status === "cancelled") break;
          }
        }
        const finalState = await redis.get<any>(stateKey);
        if (finalState && finalState.status !== "paused" && finalState.status !== "cancelled") {
          const completed = Math.min(finalState.nextIndex || 0, finalState.total || 0);
          await redis.set(stateKey, { ...finalState, status: completed >= finalState.total ? "completed" : "queued", updatedAt: Date.now() }, { ex: 60 * 60 * 24 * 7 });
        }
        message.ack();
      } catch (error) {
        console.error("EMAIL SHOP extraction queue failure", error);
        message.retry({ delaySeconds: 30 });
      }
    }
  },
};
