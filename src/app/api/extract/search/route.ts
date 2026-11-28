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
const contactPath = /contact|about|team|staff|impressum|reach-us/i;
const MAX_SITES = 1000;
const BATCH_SIZE = 1;
type SearchResult = { title: string; url: string };

function decodeHtml(value: string) {
  return value.replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">");
}
function emailsIn(value: string) {
  const decoded = decodeHtml(value).replace(/&commat;|&#64;|&#x40;/gi, "@").replace(/&period;|&#46;|&#x2e;/gi, ".");
  const cleaned = decoded.replace(/u003e(?=[A-Z0-9._%+-]+@)/gi, "").replace(/%20(?=[A-Z0-9._%+-]+@)/gi, "");
  return [...new Set((cleaned.match(emailRe) || []).map((email) => email.toLowerCase()))]
    .filter((email) => {
      const domain = email.split("@")[1] || "";
      if (excludedMailboxDomains.has(domain)) return false;
      if (["example.com", "example.org", "example.net", "company.com"].includes(domain)) return false;
      return !/\.(png|jpe?g|gif|webp|svg|ico|pdf|css|js)$/i.test(domain);
    });
}
async function fetchPublicPage(rawUrl: string) {
  const url = await assertPublicHttpUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "manual", cache: "no-store",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; EMAIL-SHOP/1.0)", "Accept": "text/html,text/plain" } });
    // Workers supports only "follow" and "manual". Reject redirects explicitly to prevent SSRF.
    if (response.status >= 300 && response.status < 400) {
      throw new Error("Website redirects are blocked for security. Enter the final destination URL instead.");
    }
    if (!response.ok) throw new Error("Website returned " + response.status);
    const type = response.headers.get("content-type") || "";
    if (!type.includes("text/html") && !type.includes("text/plain")) throw new Error("Not an HTML or text page");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty response");
    const chunks: Uint8Array[] = []; let total = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > 450000) { await reader.cancel(); throw new Error("Page is larger than the 450 KB limit"); }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return { url, html: new TextDecoder().decode(bytes) };
  } finally { clearTimeout(timer); }
}
function searchableHtml(html: string) {
  // Large inline scripts, styles and SVG markup rarely contain useful contact addresses.
  // Remove them before email matching to keep CPU use low on Cloudflare Free.
  return html.replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
}
function contactLinks(html: string, base: URL) {
  const links = new Set<string>();
  const anchorRe = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) && links.size < 1) {
    const href = decodeHtml(match[1]);
    const label = (match[2].replace(/<[^>]*>/g, " ") + " " + href).replace(/\s+/g, " ");
    if (!contactPath.test(label)) continue;
    try {
      const target = new URL(href, base);
      if (target.origin === base.origin && ["http:", "https:"].includes(target.protocol)) { target.hash = ""; links.add(target.toString()); }
    } catch { /* Ignore malformed links. */ }
  }
  return [...links];
}
function parseSearchResults(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) && results.length < MAX_SITES) {
    const attrs = match[1];
    const classMatch = attrs.match(/\bclass\s*=\s*["']([^"']*)["']/i);
    if (!classMatch || !/(?:result__a|result-link)/i.test(classMatch[1])) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    try {
      let href = decodeHtml(hrefMatch[1]);
      const parsed = new URL(href, "https://duckduckgo.com");
      const redirected = parsed.searchParams.get("uddg");
      if (redirected) href = redirected;
      const target = new URL(href);
      if (!["http:", "https:"].includes(target.protocol)) continue;
      if (target.hostname === "duckduckgo.com" || target.hostname.endsWith(".duckduckgo.com")) continue;
      const title = decodeHtml(match[2].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
      if (title) results.push({ title: title.slice(0, 180), url: target.toString() });
    } catch { /* Ignore non-result links. */ }
  }
  return results;
}

async function searchFreeSerp(query: string): Promise<SearchResult[]> {
  const results: SearchResult[] = [];
  const seenHosts = new Set<string>();
  // FreeSerp Main supports 100 results per page and offsets up to 10,000.
  // Fetch ten pages to build a maximum 1,000-site candidate list.
  for (let from = 0; from < MAX_SITES; from += 100) {
    const endpoint = new URL("https://freeserp.ai/api.php");
    endpoint.searchParams.set("index", "sites");
    endpoint.searchParams.set("q", query);
    endpoint.searchParams.set("size", "100");
    endpoint.searchParams.set("from", String(from));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(endpoint, {
        signal: controller.signal,
        cache: "no-store",
        headers: { "Accept": "application/json", "User-Agent": "EMAIL-SHOP/1.0 (public email discovery)" },
      });
      if (!response.ok) throw new Error("FreeSerp search returned HTTP " + response.status);
      const data: unknown = await response.json();
      if (!data || typeof data !== "object" || !Array.isArray((data as { results?: unknown }).results)) {
        throw new Error("FreeSerp returned an unexpected search response.");
      }
      const rawResults = (data as { results: unknown[] }).results;
      for (const raw of rawResults) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as { url?: unknown; domain?: unknown; title?: unknown };
        const rawUrl = typeof item.url === "string" ? item.url
          : typeof item.domain === "string" ? "https://" + item.domain : "";
        if (!rawUrl) continue;
        try {
          const target = new URL(rawUrl);
          if (!["http:", "https:"].includes(target.protocol)) continue;
          const host = target.hostname.toLowerCase().replace(/^www\./, "");
          if (seenHosts.has(host)) continue;
          seenHosts.add(host);
          const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : host;
          results.push({ title: title.slice(0, 180), url: target.toString() });
          if (results.length >= MAX_SITES) break;
        } catch { /* Ignore malformed search results. */ }
      }
      if (results.length >= MAX_SITES || rawResults.length < 100) break;
    } catch (error: unknown) {
      // Keep completed pages if the upstream search service fails partway through pagination.
      if (results.length) return results;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}
async function searchDuckDuckGo(query: string): Promise<SearchResult[]> {
  const endpoints = [
    "https://html.duckduckgo.com/html/?" + new URLSearchParams({ q: query }),
    "https://lite.duckduckgo.com/lite/?" + new URLSearchParams({ q: query }),
  ];
  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(endpoint, { signal: controller.signal, cache: "no-store",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; EMAIL-SHOP/1.0)", "Accept": "text/html" } });
      if (!response.ok) continue;
      const html = await response.text();
      const results = parseSearchResults(html);
      if (results.length) return results;
      if (/captcha|anomaly|unusual traffic|bot detection/i.test(html)) {
        throw new Error("The backup search source is temporarily blocking automated searches.");
      }
    } catch (error: unknown) {
      if (error instanceof Error && /blocking automated searches/.test(error.message)) throw error;
    } finally { clearTimeout(timer); }
  }
  return [];
}

async function searchWeb(query: string): Promise<SearchResult[]> {
  let primaryError = "FreeSerp did not return matching websites.";
  try {
    const results = await searchFreeSerp(query);
    if (results.length) return results;
  } catch (error: unknown) {
    primaryError = error instanceof Error ? error.message : primaryError;
  }
  const backup = await searchDuckDuckGo(query);
  if (backup.length) return backup;
  throw new Error(primaryError + " The backup search source also returned no readable results. Try a more specific keyword or enter a domain directly.");
}

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 30);
  if (blocked) return blocked;
  if (!(await isToolEnabled("extractor"))) return NextResponse.json({ error: "Email Extractor is temporarily disabled." }, { status: 503 });
  try {
    const body = await req.json();
    if (body.phase === "process") {
      const urls = Array.isArray(body.urls) ? body.urls.slice(0, BATCH_SIZE).filter((v: unknown): v is string => typeof v === "string") : [];
      const found = new Map<string, { email: string; website: string; business: string; country: string }>();
      const errors: string[] = [];
      let sitesVisited = 0;
      await Promise.all(urls.map(async (rawUrl: string) => {
        try {
          const page = await fetchPublicPage(rawUrl);
          sitesVisited++;
          const add = (html: string) => {
            for (const email of emailsIn(html)) if (!found.has(email)) {
              found.set(email, { email, website: page.url.origin, business: page.url.hostname, country: typeof body.country === "string" ? body.country.slice(0, 80) : "" });
            }
          };
          add(searchableHtml(page.html));
          for (const contact of contactLinks(page.html, page.url)) {
            try {
              const contactPage = await fetchPublicPage(contact);
              add(searchableHtml(contactPage.html));
            } catch (error: unknown) {
              errors.push(contact + ": " + (error instanceof Error ? error.message : "contact page unavailable"));
            }
          }
        } catch (error: unknown) {
          errors.push(rawUrl + ": " + (error instanceof Error ? error.message : "Could not fetch"));
        }
      }));
      return NextResponse.json({ emails: [...found.values()], sitesVisited, errors: errors.slice(0, 10) });
    }
    const keyword = typeof body.keyword === "string" ? body.keyword.trim().slice(0, 100) : "";
    const country = typeof body.country === "string" ? body.country.trim().slice(0, 80) : "";
    if (!keyword || keyword.length < 2) return NextResponse.json({ error: "Enter a keyword or domain with at least 2 characters." }, { status: 400 });
    const directDomain = /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}([\/\?#].*)?$/i.test(keyword);
    const suppliedUrls = Array.isArray(body.urls)
      ? body.urls.slice(0, 10).filter((value: unknown): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    let discovered: SearchResult[] = [];
    if (directDomain) {
      discovered = [{ title: keyword, url: /^https?:\/\//i.test(keyword) ? keyword : "https://" + keyword }];
    } else {
      try {
        discovered = await searchWeb([keyword, country, "business company contact email"].filter(Boolean).join(" "));
      } catch (error: unknown) {
        if (!suppliedUrls.length) throw error;
      }
    }
    const supplied = suppliedUrls.map((url: string) => ({ title: url.slice(0, 180), url: url.trim() }));
    const seenHosts = new Set<string>();
    const candidates = [...supplied, ...discovered].filter((item) => {
      try {
        const host = new URL(item.url).hostname.toLowerCase().replace(/^www\./, "");
        if (seenHosts.has(host)) return false;
        seenHosts.add(host);
        return true;
      } catch { return false; }
    }).slice(0, MAX_SITES);
    if (!candidates.length) {
      await recordEvent("extract_search", { keyword, country, sites: 0, found: 0 });
      return NextResponse.json({ candidates: [], totalCandidates: 0, batchSize: BATCH_SIZE, message: "No matching websites were returned by the free search source. Try a more specific keyword or enter a domain." });
    }
    await recordEvent("extract_discovery", { keyword, country, candidates: candidates.length });
    return NextResponse.json({ candidates, totalCandidates: candidates.length, batchSize: BATCH_SIZE });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Search extraction failed." }, { status: 502 });
  }
}
