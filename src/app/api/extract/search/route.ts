import { NextRequest, NextResponse } from "next/server";
import { assertPublicHttpUrl } from "@/lib/security";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";

export const runtime = "nodejs";
const emailRe = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}/gi;
const contactPath = /contact|about|team|staff|impressum|reach-us/i;
const MAX_SITES = 10;

type SearchResult = { title?: string; url?: string; description?: string };
function decodeHtml(value: string) {
  return value.replace(/&commat;/gi, "@").replace(/&#64;|&#x40;/gi, "@")
    .replace(/&period;|&#46;|&#x2e;/gi, ".").replace(/&amp;/gi, "&");
}
function emailsIn(value: string) {
  return (decodeHtml(value).match(emailRe) || []).map((email) => email.toLowerCase());
}
function csvCell(value: string) {
  return '"' + value.replace(/"/g, '""') + '"';
}
async function fetchPublicPage(rawUrl: string) {
  const url = await assertPublicHttpUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const response = await fetch(url, {
      signal: controller.signal, redirect: "error", cache: "no-store",
      headers: { "User-Agent": "EMAIL-SHOP-Contact-Finder/1.0", "Accept": "text/html,text/plain" },
    });
    if (!response.ok) throw new Error("Website returned " + response.status);
    const type = response.headers.get("content-type") || "";
    if (!type.includes("text/html") && !type.includes("text/plain")) throw new Error("Not an HTML or text page");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty response");
    const chunks: Uint8Array[] = []; let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 900_000) { await reader.cancel(); throw new Error("Page is larger than the 900 KB limit"); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return { url, html: new TextDecoder().decode(bytes) };
  } finally { clearTimeout(timer); }
}
function contactLinks(html: string, base: URL) {
  const links = new Set<string>();
  const anchorRe = /<a\\b[^>]*href\\s*=\\s*["']([^"'#]+)["'][^>]*>([\\s\\S]*?)<\\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) && links.size < 3) {
    const href = match[1].replace(/&amp;/g, "&");
    const label = (match[2].replace(/<[^>]*>/g, " ") + " " + href).replace(/\\s+/g, " ");
    if (!contactPath.test(label)) continue;
    try {
      const target = new URL(href, base);
      if (target.origin === base.origin && ["http:", "https:"].includes(target.protocol)) {
        target.hash = ""; links.add(target.toString());
      }
    } catch { /* Ignore malformed links. */ }
  }
  return [...links];
}

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 3);
  if (blocked) return blocked;
  if (!(await isToolEnabled("extractor"))) return NextResponse.json({ error: "Email Extractor is temporarily disabled." }, { status: 503 });
  try {
    const body = await req.json();
    const keyword = typeof body.keyword === "string" ? body.keyword.trim().slice(0, 100) : "";
    const country = typeof body.country === "string" ? body.country.trim().slice(0, 80) : "";
    if (!keyword || !country) return NextResponse.json({ error: "Enter both a keyword and a country." }, { status: 400 });
    if (keyword.length < 2 || country.length < 2) return NextResponse.json({ error: "Keyword and country must contain at least 2 characters." }, { status: 400 });

    const query = `${keyword} ${country} business company website contact email`;
    const searchResponse = await fetch("https://puri.li/api/search?" + new URLSearchParams({ q: query, page: "1" }), {
      signal: AbortSignal.timeout(9000), cache: "no-store", headers: { "Accept": "application/json" },
    });
    if (!searchResponse.ok) throw new Error("The free web search service is temporarily unavailable. Please try again later.");
    const searchData = await searchResponse.json() as { results?: SearchResult[] };
    const candidates = (Array.isArray(searchData.results) ? searchData.results : [])
      .filter((item) => typeof item.url === "string" && /^https?:\\/\\//i.test(item.url))
      .slice(0, MAX_SITES);
    if (!candidates.length) {
      await recordEvent("extract_search", { keyword, country, sites: 0, found: 0 });
      return NextResponse.json({ emails: [], sitesVisited: 0, errors: [], message: "No matching websites were found in the free search index. Try a broader keyword." });
    }

    const found = new Map<string, { email: string; website: string; business: string; country: string }>();
    const errors: string[] = [];
    let sitesVisited = 0;
    for (const item of candidates) {
      try {
        const page = await fetchPublicPage(item.url!);
        sitesVisited++;
        const add = (text: string, source: string) => {
          for (const email of emailsIn(text)) {
            if (!found.has(email)) found.set(email, { email, website: page.url.origin, business: (item.title || page.url.hostname).slice(0, 180), country });
          }
        };
        add(page.html, page.url.toString());
        const links = contactLinks(page.html, page.url);
        for (const link of links.slice(0, 2)) {
          try {
            const contact = await fetchPublicPage(link);
            add(contact.html, contact.url.toString());
          } catch (error: unknown) {
            errors.push(new URL(link).hostname + ": contact page unavailable");
          }
        }
      } catch (error: unknown) {
        errors.push((item.url || "Website") + ": " + (error instanceof Error ? error.message : "Could not fetch"));
      }
    }
    const emails = [...found.values()];
    await recordEvent("extract_search", { keyword, country, sites: sitesVisited, found: emails.length });
    return NextResponse.json({ emails, sitesVisited, candidates: candidates.length, errors: errors.slice(0, 10), message: emails.length ? undefined : "No public email addresses were found on the websites checked." });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Search extraction failed." }, { status: 502 });
  }
}
