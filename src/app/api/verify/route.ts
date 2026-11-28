import { NextRequest, NextResponse } from "next/server";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";
const syntax = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 12);
  if (!(await isToolEnabled("verifier"))) return NextResponse.json({ error: "This tool is temporarily disabled by the administrator." }, { status: 503 });
  if (blocked) return blocked;
  try {
    const { emails } = await req.json();
    if (!Array.isArray(emails)) return NextResponse.json({ error: "Provide an email array." }, { status: 400 });
    if (emails.length > 100) return NextResponse.json({ error: "Maximum 100 addresses per request." }, { status: 400 });
    const results = [];
    for (const raw of emails) {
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
          const dnsData = await dnsResponse.json() as { Status?: number; Answer?: { type?: number; data?: string }[] };
          if (dnsData.Status === 3) {
            mx = "missing";
            status = "no_mx_record";
          } else if (dnsData.Status !== 0) {
            mx = "not_checked";
            status = "dns_lookup_failed";
          } else {
            const records = (dnsData.Answer || []).filter((answer) => answer.type === 15 && answer.data);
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
    await recordEvent("verify", { count: results.length });
    return NextResponse.json({ results });
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
}
