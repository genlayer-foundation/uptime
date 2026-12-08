import { NextResponse } from "next/server";
import { authorized } from "@/lib/heartbeat/auth";
import { hasDatabase } from "@/lib/jobs/db";
import { signingKey } from "@/lib/signer";
import { chainIO, TESTNET_CHAIN } from "@/lib/chainbeat/chain";
import { runChainBeat } from "@/lib/chainbeat/runner";
import { ensureChainBeatTable, pgChainBeatStore } from "@/lib/chainbeat/store";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Every 5 minutes at :02, :07, … (off the Bradbury tick at :00): the GenLayer Testnet Chain
// heartbeat (lib/chainbeat/runner.ts). Signed by the Bradbury scheduler wallet.
export async function GET(request: Request) {
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!hasDatabase()) return NextResponse.json({ error: "DATABASE_URL not configured" }, { status: 503 });
  const key = signingKey("bradbury");
  if (!key) return NextResponse.json({ error: "RELAYER_KEY_BRADBURY not configured" }, { status: 503 });
  const run = () =>
    runChainBeat({
      io: chainIO(key),
      store: pgChainBeatStore,
      chainId: TESTNET_CHAIN.chainId,
      genesisHash: TESTNET_CHAIN.genesisHash,
    });
  try {
    let rec;
    try {
      rec = await run();
    } catch (error) {
      // 42P01 = undefined_table: nothing was sent (the slot claim is the first query).
      // Apply migration 015 here and run once more.
      if ((error as { code?: unknown })?.code !== "42P01") throw error;
      await ensureChainBeatTable();
      rec = await run();
    }
    return NextResponse.json(rec ?? { skipped: "slot already run" });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
