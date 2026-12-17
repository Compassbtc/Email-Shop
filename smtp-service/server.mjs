import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import ipaddr from "ipaddr.js";
import nodemailer from "nodemailer";
import sanitizeHtml from "sanitize-html";
import { startSenderQueue, createSenderJob, getSenderJob, controlSenderJob, wakeSenderQueue } from "./sender-queue.mjs";

const PORT = Number(process.env.PORT || 10000);
const TOKEN = process.env.SMTP_SERVICE_TOKEN || "";
const MAX_BODY = 1_000_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function isPublicIp(address) {
  try {
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === "ipv6" && parsed.isIPv4MappedAddress()) parsed = parsed.toIPv4Address();
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

async function resolveSmtpHost(input) {
  const host = String(input || "").trim().toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253 || /[\s/@\\\[\]%]/.test(host)) throw new Error("Enter a valid SMTP host name.");
  const ipVersion = net.isIP(host);
  const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/;
  if (!ipVersion && !hostnamePattern.test(host)) throw new Error("Enter a valid SMTP host name.");
  let addresses;
  if (ipVersion) addresses = [host];
  else {
    const answers = await Promise.allSettled([dns.resolve4(host), dns.resolve6(host)]);
    addresses = answers.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  }
  if (!addresses.length || addresses.some((address) => !isPublicIp(address))) {
    throw new Error("SMTP host must resolve only to public IP addresses.");
  }
  return { hostname: host, address: addresses[0], isIp: Boolean(ipVersion) };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("Request is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new Error("Invalid JSON request.")); }
    });
    req.on("error", reject);
  });
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

async function handleSmtp(body) {
  const smtp = body && typeof body.smtp === "object" && !Array.isArray(body.smtp) ? body.smtp : {};
  const target = await resolveSmtpHost(smtp.host);
  const port = Number(smtp.port);
  if (![465, 587].includes(port)) throw new Error("Use SMTP port 465 (SSL) or 587 (STARTTLS).");
  const user = typeof smtp.username === "string" ? smtp.username.trim().slice(0, 254) : "";
  const pass = typeof smtp.password === "string" ? smtp.password : "";
  const fromEmail = typeof smtp.fromEmail === "string" ? smtp.fromEmail.trim().slice(0, 254) : "";
  const fromName = typeof smtp.fromName === "string" ? smtp.fromName.trim().slice(0, 120) : "";
  if (!user || !pass || pass.length > 512 || !EMAIL_RE.test(fromEmail)) {
    throw new Error("Enter your SMTP username, password and valid sender email.");
  }

  const transporter = nodemailer.createTransport({
    host: target.address,
    port,
    secure: port === 465,
    requireTLS: port === 587,
    auth: { user, pass },
    connectionTimeout: 12_000,
    greetingTimeout: 12_000,
    socketTimeout: 25_000,
    tls: {
      ...(target.isIp ? {} : { servername: target.hostname }),
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    },
  });

  try {
    await transporter.verify();
    if (body.mode === "test") return { ok: true, message: "SMTP connection successful." };
    if (body.mode !== "send") throw new Error("Unknown request mode.");

    const values = Array.isArray(body.recipients) ? body.recipients : [];
    const recipients = values.every((value) => typeof value === "string")
      ? [...new Set(values.map((value) => value.trim().toLowerCase()))]
      : [];
    if (!recipients.length || recipients.some((email) => !EMAIL_RE.test(email))) {
      throw new Error("Enter valid recipient email addresses.");
    }
    if (body.consent !== true) throw new Error("Confirm that every recipient has opted in.");
    const subject = typeof body.subject === "string" ? body.subject.trim().slice(0, 180) : "";
    const htmlInput = typeof body.html === "string" ? body.html : "";
    const text = typeof body.text === "string" ? body.text.trim().slice(0, 20_000) : "";
    if (!subject || (!htmlInput.trim() && !text)) throw new Error("Add a subject and HTML or plain-text message.");
    if (htmlInput.length > 50_000) throw new Error("HTML message is too large (50 KB maximum).");

    const html = htmlInput ? sanitizeHtml(htmlInput, {
      allowedTags: sanitizeHtml.defaults.allowedTags.concat(["img", "h1", "h2", "u", "s", "del", "table", "thead", "tbody", "tr", "td", "th", "center", "hr"]),
      allowedAttributes: { a: ["href", "name", "target"], img: ["src", "alt", "width", "height"], "*": ["style"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan"] },
      allowedSchemes: ["http", "https", "mailto"],
      disallowedTagsMode: "discard",
    }) : undefined;

    const results = [];
    for (const to of recipients) {
      try {
        await transporter.sendMail({
          from: { name: fromName || fromEmail, address: fromEmail },
          to,
          subject,
          text: text || undefined,
          html,
        });
        results.push({ email: to, status: "sent" });
      } catch {
        results.push({ email: to, status: "failed", error: "SMTP provider rejected this message." });
      }
    }
    const accepted = results.filter((item) => item.status === "sent").length;
    return { accepted, failed: recipients.length - accepted, results };
  } finally {
    transporter.close();
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") return json(res, 200, { ok: true, service: "email-shop-smtp" });
  if (req.method !== "GET" && req.method !== "POST" && req.method !== "PATCH") return json(res, 404, { error: "Not found." });
  if (!["/smtp", "/jobs", "/wake"].includes(new URL(req.url || "/", "http://localhost").pathname)) return json(res, 404, { error: "Not found." });
  if (!TOKEN || !safeEqual(req.headers.authorization || "", "Bearer " + TOKEN)) return json(res, 401, { error: "Unauthorized." });
  try {
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/wake") {
      return json(res, 200, await wakeSenderQueue());
    }
    if (req.method === "GET" && url.pathname === "/jobs") {
      const job = await getSenderJob(url.searchParams.get("id"));
      return job ? json(res, 200, job) : json(res, 404, { error: "Campaign not found." });
    }
    if (req.method === "POST" && url.pathname === "/jobs") {
      const job = await createSenderJob(await readBody(req));
      return json(res, 202, job);
    }
    if (req.method === "PATCH" && url.pathname === "/jobs") {
      const body = await readBody(req);
      const job = await controlSenderJob(body.jobId, body.action);
      return json(res, 200, job);
    }
    if (req.method !== "POST" || url.pathname !== "/smtp") return json(res, 404, { error: "Not found." });
    const body = await readBody(req);
    const result = await handleSmtp(body);
    return json(res, 200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const safe = /SMTP host|valid SMTP host|port 465|username, password|valid recipient|opted in|subject|HTML message|Unknown request mode|Invalid JSON|too large|SENDER_ENCRYPTION_KEY|Background sender storage|Campaign not found|Invalid campaign|cannot perform|between 1 and 50,000|Add a subject|Complete the SMTP/.test(message)
      ? message
      : "SMTP connection or sending failed. Check your settings and provider credentials.";
    return json(res, 400, { error: safe });
  }
});

server.listen(PORT, "0.0.0.0");


startSenderQueue();
