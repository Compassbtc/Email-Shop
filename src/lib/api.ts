import { NextRequest, NextResponse } from "next/server";
import { enforceRateLimit } from "./limits";

export function getClientKey(req: NextRequest) {
  // Trust only platform-provided address headers in deployment; configure trusted proxy.
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || req.headers.get("x-real-ip") || "unknown";
}

export async function guard(req: NextRequest, limit = 20) {
  const result = await enforceRateLimit(`${req.nextUrl.pathname}:${getClientKey(req)}`, limit, "1 m");
  if (!result.success) {
    return NextResponse.json(
      { error: result.unavailable ? "Service temporarily unavailable: rate limiting is not configured." : "Too many requests. Please try again shortly." },
      { status: result.unavailable ? 503 : 429, headers: { "Retry-After": "60" } }
    );
  }
  return null;
}

export function requireAdmin(req: NextRequest) {
  const expected = process.env.ADMIN_KEY;
  const supplied = req.headers.get("x-admin-key") || "";
  if (!expected || expected.length < 32 || supplied !== expected) return false;
  return true;
}
