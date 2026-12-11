import { NextResponse } from "next/server";
import { getContractAddress, getWriteClient } from "@/lib/genlayer/client";
import { authorized } from "@/lib/heartbeat/auth";
import type { HeartbeatNet } from "@/lib/heartbeat/networks";
import { pgReady } from "@/lib/heartbeat/store-pg";
import { hasDatabase } from "@/lib/jobs/db";
import { dispatchDue, ensureChainHeartbeatJob, ensureHeartbeatJob } from "@/lib/jobs/executor";
import { executorDeps } from "@/lib/jobs/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function heartbeatOwner(net: HeartbeatNet = "bradbury"): string | null {
  try {
    return getWriteClient(net).account?.address ?? null;
  } catch {
    return null;
  }
}

// Every 5 minutes: find due jobs and start their runs. Never waits on
// consensus. The Bradbury Heartbeat example job is created here on first use
// (owner = the Bradbury scheduler wallet, RELAYER_KEY_BRADBURY via lib/signer.ts)
// and ticks hourly at :00. So is the Testnet Chain Heartbeat (same owner, every 5 minutes): an
// ordinary job from the public "chain-heartbeat" template. The Clarke Heartbeat (same owner,
// its own contract on Clarke, hourly at :30) needs migration 016, which pgReady applies when missing.
export async function GET(request: Request) {
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!hasDatabase()) return NextResponse.json({ error: "DATABASE_URL not configured" }, { status: 503 });
  try {
    const deps = await executorDeps();
    await ensureHeartbeatJob(deps.repo, heartbeatOwner(), getContractAddress() ?? null, deps.nowSec()).catch(() => null);
    await ensureChainHeartbeatJob(deps.repo, heartbeatOwner(), deps.nowSec()).catch(() => null);
    if (await pgReady().catch(() => false)) {
      const clarke = getContractAddress("clarke") ?? null;
      await ensureHeartbeatJob(deps.repo, heartbeatOwner("clarke"), clarke, deps.nowSec(), "clarke").catch(() => null);
    }
    return NextResponse.json(await dispatchDue(deps));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
