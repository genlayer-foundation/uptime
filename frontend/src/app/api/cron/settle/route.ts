import { NextResponse } from "next/server";
import { authorized } from "@/lib/heartbeat/auth";
import { hasDatabase } from "@/lib/jobs/db";
import { settle } from "@/lib/jobs/pool/pool";
import { getRepo } from "@/lib/jobs/repo";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Hourly: one batched `charge` (scheduler role 1) on the pool for every unsettled
// Bradbury run, then one for Clarke's (same pool contract, one after the other so each
// reads the last settlement id after the previous one landed). Bradbury's result is the
// top level, as before; Clarke's is under `clarke`. A no-op unless POOL_CHARGING_ENABLED=1.
export async function GET(request: Request) {
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!hasDatabase()) return NextResponse.json({ enabled: false, reason: "DATABASE_URL not configured" });
  try {
    const now = Math.floor(Date.now() / 1000);
    const bradbury = await settle(getRepo(), now);
    const clarke = await settle(getRepo(), now, { network: "clarke" }).catch((e) => ({
      error: e instanceof Error ? e.message : String(e),
    }));
    return NextResponse.json({ ...bradbury, clarke });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
