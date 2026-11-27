import { NextRequest, NextResponse } from "next/server";
import { getRedis } from "@/lib/limits";
import { requireAdmin } from "@/lib/api";

export async function GET(req: NextRequest) {
  if (!requireAdmin(req)) return NextResponse.json({ error: "Unauthorized. Check ADMIN_KEY." }, { status: 401 });
  const redis = getRedis();
  if (!redis) return NextResponse.json({ error: "Admin reporting requires Upstash Redis configuration." }, { status: 503 });
  const [stats, events, settings] = await Promise.all([
    redis.hgetall<Record<string, string>>("email-shop:stats"),
    redis.lrange<string[]>("email-shop:events", 0, 49),
    redis.hgetall<Record<string, string>>("email-shop:settings"),
  ]);
  return NextResponse.json({
    stats: stats || {},
    events: (events || []).map((item: any) => { try { return typeof item === "string" ? JSON.parse(item) : item; } catch { return null; } }).filter(Boolean),
    settings: settings || { extractorEnabled: "true", verifierEnabled: "true", sorterEnabled: "true", senderEnabled: "true" },
    redisConfigured: true,
  });
}
