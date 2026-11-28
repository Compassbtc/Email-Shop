import { NextRequest, NextResponse } from "next/server";
import { assertPublicHttpUrl } from "@/lib/security";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";

export const runtime = "nodejs";
const emailRe = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const excludedMailboxDomains = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "outlook.co.uk",
  "hotmail.com", "hotmail.co.uk", "live.com", "live.co.uk", "msn.com",
]);

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 8);
  if (!(await isToolEnabled("extractor"))) return NextResponse.json({ error: "This tool is temporarily disabled by the administrator." }, { status: 503 });
  if (blocked) return blocked;
  try {
    const body = await req.json();
    const urls = Array.isArray(body.urls) ? body.urls.slice(0, 10) : [];
    if (!urls.length) return NextResponse.json({ error: "Provide at least one URL." }, { status: 400 });
    const found = new Set<string>();
    const errors: string[] = [];
    for (const raw of urls) {
      try {
        const url = await assertPublicHttpUrl(String(raw));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 7_000);
        // Redirects are rejected to prevent redirect-based SSRF.
        const response = await fetch(url, {
          signal: controller.signal,
          redirect: "manual",
          headers: { "User-Agent": "EmailShopBot/1.0 (+public-contact-extraction)", "Accept": "text/html,text/plain" },
          cache: "no-store",
        }).finally(() => clearTimeout(timer));
        // Workers supports only "follow" and "manual". Reject redirects explicitly to prevent SSRF.
        if (response.status >= 300 && response.status < 400) {
          throw new Error("Website redirects are blocked for security. Enter the final destination URL instead.");
        }
        if (!response.ok) throw new Error(`Website returned ${response.status}`);
        const type = response.headers.get("content-type") || "";
        if (!type.includes("text/html") && !type.includes("text/plain")) throw new Error("Unsupported page type.");
        const reader = response.body?.getReader();
        if (!reader) throw new Error("Empty response.");
        let total = 0;
        const chunks: Uint8Array[] = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > 1_000_000) { await reader.cancel(); throw new Error("Page exceeds the 1 MB processing limit."); }
          chunks.push(value);
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        const text = new TextDecoder().decode(bytes);
        const cleaned = text.replace(/u003e(?=[A-Z0-9._%+-]+@)/gi, "").replace(/%20(?=[A-Z0-9._%+-]+@)/gi, "");
        for (const email of cleaned.match(emailRe) || []) {
          const normalized = email.toLowerCase();
          const domain = normalized.split("@")[1] || "";
          if (["example.com", "example.org", "example.net", "company.com"].includes(domain)) continue;
          if (/\.(png|jpe?g|gif|webp|svg|ico|pdf|css|js)$/i.test(domain)) continue;
        for (const email of emails) { const normalized = email.toLowerCase(); if (!excludedMailboxDomains.has(normalized.split("@")[1] || "")) found.add(normalized); }
        }
      } catch (error: any) {
        errors.push(`${String(raw).slice(0, 180)}: ${error.message || "Could not fetch"}`);
      }
    }
    await recordEvent("extract", { urls: urls.length, found: found.size });
    return NextResponse.json({ emails: [...found], errors });
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
}
