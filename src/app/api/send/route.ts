import { NextRequest, NextResponse } from "next/server";
import nodemailer from "nodemailer";
import sanitizeHtml from "sanitize-html";
import { isIP } from "node:net";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";
import { isPublicIp, resolvePublicAddresses } from "@/lib/security";

export const runtime = "nodejs";
const syntax = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const cleanText = (v: unknown, max: number) => typeof v === "string" ? v.trim().slice(0, max) : "";

async function validateSmtpHost(hostInput: string) {
  const rawHost = hostInput.trim().toLowerCase();
  const unwrappedHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const host = unwrappedHost.replace(/\.$/, "");
  if (!host || host.length > 253 || /[\s/@\\\[\]%]/.test(host)) {
    throw new Error("Enter a valid SMTP host name.");
  }

  const ipVersion = isIP(host);
  const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*\.?$/;
  if (!ipVersion && !hostnamePattern.test(host)) {
    throw new Error("Enter a valid SMTP host name.");
  }

  const addresses = ipVersion ? [host] : await resolvePublicAddresses(host);
  if (!addresses.length || addresses.some((address) => !isPublicIp(address))) {
    throw new Error("SMTP host must resolve only to public IP addresses.");
  }

  // Pin the connection to an address we just checked. Keep the original
  // hostname for TLS SNI and certificate-name verification.
  return { hostname: host, address: addresses[0], isIp: Boolean(ipVersion) };
}

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 3);
  if (!(await isToolEnabled("sender"))) return NextResponse.json({ error: "Email Sender is temporarily disabled." }, { status: 503 });
  if (blocked) return blocked;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
    }
    const body = parsed as Record<string, unknown>;
    const smtp = body.smtp && typeof body.smtp === "object" && !Array.isArray(body.smtp)
      ? body.smtp as Record<string, unknown>
      : {};
    const mode = body.mode;
    const smtpTarget = await validateSmtpHost(cleanText(smtp.host, 253));
    const port = Number(smtp.port);
    if (![465, 587].includes(port)) return NextResponse.json({ error: "Use SMTP port 465 (SSL) or 587 (STARTTLS)." }, { status: 400 });
    const user = cleanText(smtp.username, 254);
    const pass = typeof smtp.password === "string" ? smtp.password : "";
    const fromEmail = cleanText(smtp.fromEmail, 254);
    const fromName = cleanText(smtp.fromName, 120);
    if (!user || !pass || pass.length > 512 || !syntax.test(fromEmail)) return NextResponse.json({ error: "Enter your SMTP username, password and valid sender email." }, { status: 400 });
    const transporter = nodemailer.createTransport({
      // Connect to the vetted IP to prevent a second DNS lookup at connect time.
      host: smtpTarget.address,
      port,
      secure: port === 465,
      requireTLS: port === 587,
      auth: { user, pass },
      connectionTimeout: 12_000,
      greetingTimeout: 12_000,
      socketTimeout: 25_000,
      tls: {
        // Preserve hostname verification and SNI when connecting by IP.
        ...(smtpTarget.isIp ? {} : { servername: smtpTarget.hostname }),
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      },
    });
    try {
      await transporter.verify();
      if (mode === "test") return NextResponse.json({ ok: true, message: "SMTP connection successful." });
      if (mode !== "send") return NextResponse.json({ error: "Unknown request mode." }, { status: 400 });
      const recipientValues: unknown[] = Array.isArray(body.recipients) ? body.recipients : [];
      const recipients: string[] = recipientValues.every((value): value is string => typeof value === "string")
        ? [...new Set(recipientValues.map((value) => value.trim().toLowerCase()))]
        : [];
      if (!recipients.length || recipients.length > 100 || recipients.some((e: string) => !syntax.test(e))) return NextResponse.json({ error: "Enter 1–100 valid recipient addresses per batch." }, { status: 400 });
      if (body.consent !== true) return NextResponse.json({ error: "Confirm that every recipient has opted in." }, { status: 400 });
      const subject = cleanText(body.subject, 180);
      const htmlInput = typeof body.html === "string" ? body.html : "";
      const text = cleanText(body.text, 20_000);
      if (!subject || (!htmlInput.trim() && !text)) return NextResponse.json({ error: "Add a subject and HTML or plain-text message." }, { status: 400 });
      if (htmlInput.length > 50_000) return NextResponse.json({ error: "HTML message is too large (50 KB maximum)." }, { status: 400 });
      const html = htmlInput ? sanitizeHtml(htmlInput, {
        allowedTags: sanitizeHtml.defaults.allowedTags.concat(["img", "h1", "h2", "u", "s", "del", "table", "thead", "tbody", "tr", "td", "th", "center", "hr"]),
        allowedAttributes: { a: ["href", "name", "target"], img: ["src", "alt", "width", "height"], "*": ["style"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan"] },
        allowedSchemes: ["http", "https", "mailto"],
        disallowedTagsMode: "discard",
      }) : undefined;
      const results: { email: string; status: string; error?: string }[] = [];
      for (const to of recipients) {
        try {
          await transporter.sendMail({ from: { name: fromName || fromEmail, address: fromEmail }, to, subject, text: text || undefined, html });
          results.push({ email: to, status: "sent" });
        } catch {
          results.push({ email: to, status: "failed", error: "SMTP provider rejected this message." });
        }
      }
      const accepted = results.filter(x => x.status === "sent").length;
      await recordEvent("send", { recipients: recipients.length, accepted });
      return NextResponse.json({ accepted, failed: recipients.length - accepted, results });
    } finally {
      transporter.close();
    }
  } catch (error) {
    const message = error instanceof Error && /SMTP host|valid SMTP host/.test(error.message) ? error.message : "SMTP connection or sending failed. Check your settings and provider credentials.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
