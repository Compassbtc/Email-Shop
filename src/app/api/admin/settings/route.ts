import { NextRequest, NextResponse } from "next/server";
import { getRedis } from "@/lib/limits";
import { requireAdmin } from "@/lib/api";

const allowed = ["extractorEnabled", "verifierEnabled", "sorterEnabled", "senderEnabled"];
export async function POST(req: NextRequest) {
  if (!requireAdmin(req)) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  const redis = getRedis();
  if (!redis) return NextResponse.json({ error: "Settings persistence requires Upstash Redis." }, { status: 503 });
  try {
    const body = await req.json();
    const updates: Record<string, string> = {};
    for (const key of allowed) if (typeof body[key] === "boolean") updates[key] = String(body[key]);
    if (!Object.keys(updates).length) return NextResponse.json({ error: "No valid settings supplied." }, { status: 400 });
    await redis.hset("email-shop:settings", updates);
    return NextResponse.json({ settings: await redis.hgetall("email-shop:settings") });
  } catch {
    return NextResponse.json({ error: "Invalid settings request." }, { status: 400 });
  }
}
