import { NextRequest, NextResponse } from "next/server";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";

const syntax = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;

type DnsAnswer = { type?: number; data?: string };
type DnsResponse = { Status?: number; Answer?: DnsAnswer[] };

async function lookupMx(domain: string): Promise<"found" | "missing" | "not_checked"> {
  const endpoints = [
    "https://cloudflare-dns.com/dns-query",
    "https://dns.google/resolve",
  ];

  for (const endpoint of endpoints) {
    try {
      const url = new URL(endpoint);
      url.searchParams.set("name", domain);
      url.searchParams.set("type", "MX");
      const response = await fetch(url, {
        headers: endpoint.includes("cloudflare-dns.com")
          ? { accept: "application/dns-json" }
          : { accept: "application/json" },
        signal: AbortSignal.timeout(3500),
      });
      if (!response.ok) continue;

      const data = await response.json() as DnsResponse;
      if (data.Status === 3) return "missing";
      if (data.Status !== 0) continue;

      const records = (data.Answer || []).filter(
        (answer) => answer.type === 15 && answer.data
      );
      return records.length ? "found" : "missing";
    } catch {
      // Try the secondary public DNS-over-HTTPS resolver.
    }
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
  if (body.emails.length > 100) {
    return NextResponse.json({ error: "Maximum 100 addresses per request." }, { status: 400 });
  }

  try {
    const normalized = body.emails.map((raw) => {
      const email = String(raw).trim().toLowerCase();
      const format = syntax.test(email);
      const domain = email.split("@")[1] || "";
      return { email, format, domain };
    });

    // Look up each unique domain once instead of repeating the same DNS request
    // for every mailbox at that domain.
    const domains = Array.from(new Set(
      normalized.filter((item) => item.format).map((item) => item.domain)
    ));
    const mxResults = await mapWithConcurrency(domains, 8, async (domain) => ({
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

    // Analytics must never turn a successful verification into a failed request.
    try {
      await recordEvent("verify", { count: results.length });
    } catch {
      // Ignore optional analytics storage failures.
    }

    return NextResponse.json({ results });
  } catch {
    return NextResponse.json(
      { error: "Verification could not be completed. Please try again." },
      { status: 500 }
    );
  }
}
