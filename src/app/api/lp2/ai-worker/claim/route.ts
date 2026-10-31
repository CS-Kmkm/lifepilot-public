import { NextResponse } from "next/server";
import { failure, success } from "@/platform/http";
import { requireWorker } from "@/platform/ai-worker-auth";
import { getLp2Runtime } from "@/lp2/runtime";

/** #182: the worker's poll. Hands out one queued Context with its material, or 204 when there is none. Records liveness too. */
export async function POST(request: Request) {
  try {
    const { owner, recheck } = await requireWorker(request);
    const claim = await (await getLp2Runtime()).aiContext.claim(owner, recheck);
    return claim ? success(claim) : new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return failure(error); }
}
