import { NextRequest, NextResponse } from "next/server";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";

// Keep syntax validation separate from DNS checks: DNS can never prove a mailbox exists.
const excludedMailboxDomains = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "outlook.co.uk",
  "hotmail.com", "hotmail.co.uk", "live.com", "live.co.uk", "msn.com",
]);
function isValidEmail(value: string): boolean {
  if (!value || value.length > 254 || /[\s<>(),;:"\\]/.test(value)) return false;
  const parts = value.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64 || !domain || domain.length > 253) return false;
  if (!/^[a-z0-9.!#$%&'*+/=?^_\x60{|}~-]+$/i.test(local)) return false;
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;

  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((label) =>
    !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
  )) return false;
  const tld = labels[labels.length - 1];
  return tld.length >= 2 && /^[a-z][a-z0-9-]*[a-z0-9]$|^[a-z]{2,}$/i.test(tld);
}

type DnsAnswer = { type?: number; data?: string };
type DnsResponse = { Status?: number; Answer?: DnsAnswer[] };

async function dnsQuery(endpoint: string, domain: string, type: "MX" | "A" | "AAAA"): Promise<DnsResponse | null> {
  try {
    const url = new URL(endpoint);
    url.searchParams.set("name", domain);
    url.searchParams.set("type", type);
    // Retry transient network failures; large batches can otherwise turn
    // temporary resolver delays into thousands of false "unconfirmed" results.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(url, {
          headers: endpoint.includes("cloudflare-dns.com")
            ? { accept: "application/dns-json" }
            : { accept: "application/json" },
          signal: AbortSignal.timeout(5000),
          cache: "no-store",
        });
        if (!response.ok) {
          if (attempt === 0 && response.status >= 500) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            continue;
          }
          return null;
        }
        return await response.json() as DnsResponse;
      } catch {
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function lookupMx(domain: string): Promise<"found" | "missing" | "not_checked"> {
  const endpoints = [
    "https://cloudflare-dns.com/dns-query",
    "https://dns.google/resolve",
  ];

  for (const endpoint of endpoints) {
    const mxData = await dnsQuery(endpoint, domain, "MX");
    if (!mxData) continue;
    if (mxData.Status === 3) return "missing";
    if (mxData.Status !== 0) continue;

    const mxRecords = (mxData.Answer || []).filter(
      (answer) => answer.type === 15 && answer.data
    );
    // RFC 7505 Null MX explicitly states that the domain does not accept email.
    if (mxRecords.some((answer) => answer.data?.trim() === "0 .")) return "missing";
    if (mxRecords.length) return "found";

    // RFC 5321 implicit MX: if there is no MX record, a domain with A/AAAA
    // records may still receive mail at its own host name.
    const [aData, aaaaData] = await Promise.all([
      dnsQuery(endpoint, domain, "A"),
      dnsQuery(endpoint, domain, "AAAA"),
    ]);
    if ([aData, aaaaData].some((data) =>
      data?.Status === 0 && (data.Answer || []).some((answer) =>
        answer.type === 1 || answer.type === 28
      )
    )) return "found";

    if (aData?.Status === 3 && aaaaData?.Status === 3) return "missing";
    if (aData?.Status === 0 && aaaaData?.Status === 0) return "missing";
    // Inconclusive A/AAAA responses: try the secondary resolver.
  }

  return "not_checked";
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  async function worker() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
  );
  return results;
}

export async function POST(req: NextRequest) {
  if (!(await isToolEnabled("verifier"))) {
    return NextResponse.json({ error: "This tool is temporarily disabled by the administrator." }, { status: 503 });
  }

  const blocked = await guard(req, 12);
  if (blocked) return blocked;

  let body: { emails?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "The request body must be valid JSON." }, { status: 400 });
  }

  if (!Array.isArray(body.emails)) {
    return NextResponse.json({ error: "Provide an email array." }, { status: 400 });
  }
  if (body.emails.length > 10000) {
    return NextResponse.json({ error: "Maximum 10,000 addresses per request." }, { status: 400 });
  }

  try {
    const normalized = body.emails.map((raw) => {
      const email = String(raw).trim().toLowerCase();
      const format = isValidEmail(email);
      const domain = email.split("@")[1] || "";
      return { email, format, domain };
    }).filter((item) => !excludedMailboxDomains.has(item.domain));

    // Query each distinct valid domain once. Higher concurrency reduces timeouts
    // when a batch contains many different domains.
    const domains = Array.from(new Set(
      normalized.filter((item) => item.format).map((item) => item.domain)
    ));
    const mxResults = await mapWithConcurrency(domains, 16, async (domain) => ({
      domain,
      mx: await lookupMx(domain),
    }));
    const mxByDomain = new Map(mxResults.map((item) => [item.domain, item.mx]));

    const results = normalized.map(({ email, format, domain }) => {
      const mx = format ? (mxByDomain.get(domain) || "not_checked") : "not_checked";
      let status = "invalid_format";
      if (format) {
        status = mx === "found"
          ? "domain_accepts_mail"
          : mx === "missing"
            ? "no_mx_record"
            : "dns_lookup_failed";
      }
      return { email, format: format ? "valid" : "invalid", domain, mx, status };
    });

    try {
      await recordEvent("verify", { count: results.length });
    } catch {
      // Optional analytics must not fail verification.
    }

    return NextResponse.json({ results });
  } catch {
    return NextResponse.json(
      { error: "Verification could not be completed. Please try again." },
      { status: 500 }
    );
  }
}
