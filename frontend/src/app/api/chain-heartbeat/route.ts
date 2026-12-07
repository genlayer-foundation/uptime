import { NextResponse } from "next/server";
import { CHAIN_HEARTBEAT_CONTRACT, TESTNET_CHAIN } from "@/lib/chainbeat/chain";
import { getChainBeats } from "@/lib/chainbeat/store";
import { chainBeatRow, summarizeChainBeats } from "@/lib/chainbeat/summary";
import { hasDatabase } from "@/lib/jobs/db";

export const dynamic = "force-dynamic";

// Public, read-only. GenLayer Testnet Chain heartbeat (lib/chainbeat).
//   /api/chain-heartbeat?hours=24              summary + latest run
//   /api/chain-heartbeat?hours=24&format=rows  one flat row per run (Grafana)
export async function GET(request: Request) {
  const url = new URL(request.url);
  const hours = Math.min(Math.max(Number(url.searchParams.get("hours")) || 24, 1), 24 * 90);
  const nowSec = Math.floor(Date.now() / 1000);
  const since = nowSec - hours * 3600;
  if (!hasDatabase()) {
    return NextResponse.json({ error: "The chain heartbeat is not recording on this server (no database)." }, { status: 503 });
  }
  let runs;
  try {
    runs = await getChainBeats(since);
  } catch (e) {
    // Database down, over quota, or migration 015 not applied: a fixed body, never the driver's message.
    const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : null;
    console.error("chain heartbeat store unavailable", code, e instanceof Error ? e.message : String(e));
    return NextResponse.json(
      { error: "database_unavailable", code },
      { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "300" } }
    );
  }
  if (url.searchParams.get("format") === "rows") return NextResponse.json(runs.map(chainBeatRow));
  return NextResponse.json({
    network: TESTNET_CHAIN.name,
    chainId: TESTNET_CHAIN.chainId,
    rpc: TESTNET_CHAIN.rpc,
    explorerUrl: TESTNET_CHAIN.explorer,
    contract: CHAIN_HEARTBEAT_CONTRACT,
    hours,
    summary: summarizeChainBeats(runs, since, nowSec),
    latest: runs.length ? chainBeatRow(runs[runs.length - 1]) : null,
  });
}
