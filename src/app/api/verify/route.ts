import { NextRequest, NextResponse } from "next/server";
import { resolveMx } from "node:dns/promises";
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
          const records = await resolveMx(domain);
          mx = records.length ? "found" : "missing";
          status = records.length ? "domain_accepts_mail" : "no_mx_record";
        } catch {
          mx = "missing";
          status = "no_mx_record";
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
