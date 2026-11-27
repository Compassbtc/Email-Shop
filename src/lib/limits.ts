import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";

const redis = process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
  ? Redis.fromEnv()
  : null;
const local = new Map<string, { count: number; reset: number }>();

export async function enforceRateLimit(key: string, limit: number, window: `${number} m` | `${number} h` = "1 m") {
  if (redis) {
    const limiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(limit, window),
      prefix: "email-shop:ratelimit",
    });
    const result = await limiter.limit(key);
    return { success: result.success, remaining: result.remaining, reset: result.reset };
  }

  if (process.env.NODE_ENV === "production") {
    return { success: false, remaining: 0, reset: Date.now() + 60_000, unavailable: true };
  }
  const now = Date.now();
  const duration = window.endsWith(" h") ? Number.parseInt(window) * 3_600_000 : Number.parseInt(window) * 60_000;
  const current = local.get(key);
  if (!current || current.reset <= now) {
    local.set(key, { count: 1, reset: now + duration });
    return { success: true, remaining: limit - 1, reset: now + duration };
  }
  current.count += 1;
  return { success: current.count <= limit, remaining: Math.max(0, limit - current.count), reset: current.reset };
}

export function getRedis() { return redis; }

export async function recordEvent(type: string, details: Record<string, unknown> = {}) {
  if (!redis) return;
  const entry = JSON.stringify({ type, at: new Date().toISOString(), ...details });
  await redis.lpush("email-shop:events", entry);
  await redis.ltrim("email-shop:events", 0, 499);
  await redis.hincrby("email-shop:stats", type, 1);
}


export async function isToolEnabled(tool: "extractor" | "verifier" | "sorter" | "sender") {
  if (!redis) return true;
  const value = await redis.hget<string>("email-shop:settings", `${tool}Enabled`);
  return value !== "false";
}
