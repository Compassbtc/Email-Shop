import { NextRequest, NextResponse } from "next/server";
import { guard } from "@/lib/api";
import { recordEvent, isToolEnabled } from "@/lib/limits";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const blocked = await guard(req, 30);
  if (blocked) return blocked;
  if (!(await isToolEnabled("extractor"))) {
    return NextResponse.json({ error: "Email Extractor is temporarily disabled." }, { status: 503 });
  }

  const serviceUrl = process.env.EXTRACTOR_SERVICE_URL?.replace(/\/$/, "");
  const serviceToken = process.env.EXTRACTOR_SERVICE_TOKEN;
  if (!serviceUrl || !serviceToken) {
    return NextResponse.json(
      { error: "The extraction service is not connected yet. Configure its Render URL and service token." },
      { status: 503 }
    );
  }

  try {
    const body = await req.json();
    const upstream = await fetch(serviceUrl + "/api/extract/search", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer " + serviceToken,
      },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(60000),
    });
    const data = await upstream.json().catch(() => ({ error: "The extraction service returned an unreadable response." }));
    if (upstream.ok && body?.phase !== "process") {
      await recordEvent("extract_discovery_page", {
        keyword: typeof body?.keyword === "string" ? body.keyword.slice(0, 100) : "",
        country: typeof body?.country === "string" ? body.country.slice(0, 80) : "",
        offset: Number.isInteger(body?.offset) ? body.offset : 0,
        candidates: Array.isArray(data?.candidates) ? data.candidates.length : 0,
      });
    }
    return NextResponse.json(data, { status: upstream.status });
  } catch (error: unknown) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "The extraction service could not be reached." },
      { status: 502 }
    );
  }
}
