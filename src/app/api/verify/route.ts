import { NextRequest, NextResponse } from "next/server";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";

const syntax = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
    const results = [];
    for (const raw of body.emails) {
      const email = String(raw).trim().toLowerCase();
      const format = syntax.test(email);
      const domain = email.split("@")[1] || "";
      let mx = "not_checked";
      let status = "invalid_format";

      if (format) {
        try {
          const dnsUrl = new URL("https://cloudflare-dns.com/dns-query");
          dnsUrl.searchParams.set("name", domain);
          dnsUrl.searchParams.set("type", "MX");
          const dnsResponse = await fetch(dnsUrl, {
            headers: { accept: "application/dns-json" },
            signal: AbortSignal.timeout(5000),
          });
          if (!dnsResponse.ok) throw new Error("DNS lookup unavailable");

          const dnsData = await dnsResponse.json() as {
            Status?: number;
            Answer?: { type?: number; data?: string }[];
          };

          if (dnsData.Status === 3) {
            mx = "missing";
            status = "no_mx_record";
          } else if (dnsData.Status !== 0) {
            status = "dns_lookup_failed";
          } else {
            const records = (dnsData.Answer || []).filter(
              (answer) => answer.type === 15 && answer.data
            );
            mx = records.length ? "found" : "missing";
            status = records.length ? "domain_accepts_mail" : "no_mx_record";
          }
        } catch {
          mx = "not_checked";
          status = "dns_lookup_failed";
        }
      }

      results.push({ email, format: format ? "valid" : "invalid", domain, mx, status });
    }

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
