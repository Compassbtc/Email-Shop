import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import ipaddr from "ipaddr.js";
import nodemailer from "nodemailer";
import sanitizeHtml from "sanitize-html";
import { Redis } from "@upstash/redis";

const redis = process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
  ? Redis.fromEnv()
  : null;
const QUEUE_KEY = "email-shop:sender:queue";
const ACTIVE_KEY = "email-shop:sender:active";
const JOB_PREFIX = "email-shop:sender:job:";
const EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;
const MAX_RECIPIENTS = 50_000;
const JOB_TTL = 60 * 60 * 24 * 30;
let running = false;
let timer;

function encryptionKey() {
  const raw = process.env.SENDER_ENCRYPTION_KEY || "";
  const key = /^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("SENDER_ENCRYPTION_KEY must be a 32-byte key encoded as 64 hex characters or base64.");
  return key;
}
function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
}
function decrypt(value) {
  const [iv, tag, data] = String(value).split(".");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"));
}
function publicJob(job) {
  const { encryptedPayload, ...safe } = job;
  return safe;
}
async function save(job) {
  job.updatedAt = Date.now();
  await redis.set(JOB_PREFIX + job.id, job, { ex: JOB_TTL });
  return job;
}
function isPublicIp(address) {
  try {
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === "ipv6" && parsed.isIPv4MappedAddress()) parsed = parsed.toIPv4Address();
    return parsed.range() === "unicast";
  } catch { return false; }
}
async function smtpTransport(smtp) {
  const host = String(smtp.host || "").trim().toLowerCase().replace(/\\.$/, "");
  if (!host || host.length > 253 || /[\\s/@\\\\\\[\\]%]/.test(host)) throw new Error("Invalid SMTP host.");
  const ipVersion = net.isIP(host);
  const pattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/;
  if (!ipVersion && !pattern.test(host)) throw new Error("Invalid SMTP host.");
  let addresses;
  if (ipVersion) addresses = [host];
  else {
    const answers = await Promise.allSettled([dns.resolve4(host), dns.resolve6(host)]);
    addresses = answers.flatMap((x) => x.status === "fulfilled" ? x.value : []);
  }
  if (!addresses.length || addresses.some((address) => !isPublicIp(address))) throw new Error("SMTP host must resolve only to public IP addresses.");
  const port = Number(smtp.port);
  if (![465, 587].includes(port)) throw new Error("Use SMTP port 465 or 587.");
  return nodemailer.createTransport({
    host: addresses[0], port, secure: port === 465, requireTLS: port === 587,
    auth: { user: smtp.username, pass: smtp.password },
    connectionTimeout: 12_000, greetingTimeout: 12_000, socketTimeout: 25_000,
    tls: { ...(ipVersion ? {} : { servername: host }), rejectUnauthorized: true, minVersion: "TLSv1.2" },
  });
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function createSenderJob(body) {
  if (!redis) throw new Error("Background sender storage is not configured. Add the Upstash Redis URL and token to the SMTP service.");
  if (body?.consent !== true) throw new Error("Confirm that every recipient opted in and that the message includes unsubscribe instructions.");
  const recipients = Array.isArray(body.recipients) && body.recipients.every((x) => typeof x === "string")
    ? [...new Set(body.recipients.map((x) => x.trim().toLowerCase()))] : [];
  if (!recipients.length || recipients.length > MAX_RECIPIENTS || recipients.some((x) => !EMAIL_RE.test(x))) {
    throw new Error("Provide between 1 and 50,000 valid, unique recipient addresses.");
  }
  const smtp = body.smtp && typeof body.smtp === "object" ? body.smtp : {};
  if (!smtp.host || !smtp.username || !smtp.password || !EMAIL_RE.test(String(smtp.fromEmail || ""))) {
    throw new Error("Complete the SMTP host, username, password and sender email.");
  }
  const subject = String(body.subject || "").trim().slice(0, 180);
  const htmlInput = typeof body.html === "string" ? body.html : "";
  const text = typeof body.text === "string" ? body.text.trim().slice(0, 20_000) : "";
  if (!subject || (!htmlInput.trim() && !text)) throw new Error("Add a subject and message.");
  if (htmlInput.length > 50_000) throw new Error("HTML message is too large (50 KB maximum).");
  const html = htmlInput ? sanitizeHtml(htmlInput, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(["img","h1","h2","u","s","del","table","thead","tbody","tr","td","th","center","hr"]),
    allowedAttributes: { a:["href","name","target"], img:["src","alt","width","height"], "*":["style"], td:["colspan","rowspan"], th:["colspan","rowspan"] },
    allowedSchemes: ["http","https","mailto"], disallowedTagsMode: "discard",
  }) : "";
  const id = randomBytes(16).toString("hex");
  const job = {
    id, status: "queued", total: recipients.length, sent: 0, failed: 0, pending: recipients.length,
    attempts: 0, results: [], createdAt: Date.now(), updatedAt: Date.now(),
    subject, fromEmail: String(smtp.fromEmail), encryptedPayload: encrypt({ smtp, recipients, subject, html, text }),
  };
  await save(job);
  await redis.lpush(QUEUE_KEY, id);
  return publicJob(job);
}
export async function getSenderJob(id) {
  if (!redis || !/^[a-f0-9]{32}$/.test(String(id || ""))) return null;
  const job = await redis.get(JOB_PREFIX + id);
  return job ? publicJob(job) : null;
}
export async function controlSenderJob(id, action) {
  if (!redis) throw new Error("Background sender storage is not configured.");
  if (!/^[a-f0-9]{32}$/.test(String(id || ""))) throw new Error("Invalid campaign ID.");
  const job = await redis.get(JOB_PREFIX + id);
  if (!job) throw new Error("Campaign not found or expired.");
  if (action === "pause" && ["queued","processing"].includes(job.status)) job.status = "paused";
  else if (action === "resume" && ["paused","failed"].includes(job.status)) {
    job.status = "queued";
    await redis.lpush(QUEUE_KEY, id);
  } else if (action === "cancel" && !["completed","cancelled"].includes(job.status)) job.status = "cancelled";
  else throw new Error("This campaign cannot perform that action.");
  await save(job);
  return publicJob(job);
}
async function processOne() {
  if (!redis || running) return;
  running = true;
  let id;
  let transporter;
  try {
    id = await redis.rpop(QUEUE_KEY);
    if (!id) return;
    let job = await redis.get(JOB_PREFIX + id);
    if (!job || job.status !== "queued") return;
    await redis.set(ACTIVE_KEY, id, { ex: 60 * 60 });
    job.status = "processing";
    await save(job);
    const payload = decrypt(job.encryptedPayload);
    transporter = await smtpTransport(payload.smtp);
    await transporter.verify();
    const maxPerHour = Math.max(1, Math.min(10_000, Number(process.env.SENDER_MAX_PER_HOUR || 3600)));
    const delay = Math.ceil(3_600_000 / maxPerHour);
    const completed = new Set((job.results || []).filter((r) => r.status === "sent" || r.status === "failed").map((r) => r.email));
    for (const email of payload.recipients) {
      job = await redis.get(JOB_PREFIX + id);
      if (!job || ["paused","cancelled"].includes(job.status)) break;
      if (completed.has(email)) continue;
      let sent = false;
      let errorMessage = "SMTP provider rejected this message.";
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await transporter.sendMail({
            from: { name: payload.smtp.fromName || payload.smtp.fromEmail, address: payload.smtp.fromEmail },
            to: email, subject: payload.subject, text: payload.text || undefined, html: payload.html || undefined,
          });
          sent = true;
          job.attempts += attempt;
          break;
        } catch {
          errorMessage = "Temporary SMTP delivery failure.";
          job.attempts += 1;
          if (attempt < 3) await wait(1000 * (2 ** (attempt - 1)));
        }
      }
      job.results = [...(job.results || []), { email, status: sent ? "sent" : "failed", attempts: sent ? undefined : 3, error: sent ? undefined : errorMessage }];
      job.sent = job.results.filter((r) => r.status === "sent").length;
      job.failed = job.results.filter((r) => r.status === "failed").length;
      job.pending = Math.max(0, job.total - job.sent - job.failed);
      await save(job);
      if (job.pending > 0) await wait(delay);
    }
    job = await redis.get(JOB_PREFIX + id);
    if (job) {
      if (job.status === "processing") job.status = job.pending === 0 ? "completed" : "queued";
      await save(job);
      if (job.status === "queued") await redis.lpush(QUEUE_KEY, id);
    }
  } catch (error) {
    if (id && redis) {
      const job = await redis.get(JOB_PREFIX + id);
      if (job && !["paused","cancelled","completed"].includes(job.status)) {
        job.status = "failed";
        job.error = error instanceof Error ? error.message.slice(0, 180) : "Background worker failed.";
        await save(job);
      }
    }
    console.error("EMAIL SHOP sender worker error", error);
  } finally {
    if (transporter) transporter.close();
    if (redis) await redis.del(ACTIVE_KEY);
    running = false;
  }
}
export function startSenderQueue() {
  if (!redis || timer) return;
  timer = setInterval(() => { void processOne(); }, 1500);
  void (async () => {
    const activeId = await redis.get(ACTIVE_KEY);
    if (activeId) {
      const job = await redis.get(JOB_PREFIX + activeId);
      if (job && job.status === "processing") {
        job.status = "queued";
        await save(job);
        await redis.lpush(QUEUE_KEY, activeId);
      }
      await redis.del(ACTIVE_KEY);
    }
    await processOne();
  })().catch((error) => console.error("EMAIL SHOP sender recovery error", error));
}
export async function wakeSenderQueue() {
  void processOne();
  return { ok: true, workerConfigured: Boolean(redis), running };
}
