import { NextRequest, NextResponse } from "next/server";
import { isToolEnabled } from "@/lib/limits";
import { guard } from "@/lib/api";
export async function GET(req: NextRequest) {
  const blocked = await guard(req, 60);
  if (blocked) return blocked;
  const [extractor, verifier, sorter, sender] = await Promise.all([
    isToolEnabled("extractor"), isToolEnabled("verifier"), isToolEnabled("sorter"), isToolEnabled("sender"),
  ]);
  return NextResponse.json({ extractor, verifier, sorter, sender });
}
