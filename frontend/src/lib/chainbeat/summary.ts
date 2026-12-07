// Summary of chain heartbeat runs for /api/chain-heartbeat.
import { SLOT_SEC, type ChainBeatRecord } from "./runner";

function pct(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

export function summarizeChainBeats(runs: ChainBeatRecord[], sinceSec: number, nowSec: number) {
  // Slots that started inside the window and are over (the current one may still be running).
  const first = Math.ceil(sinceSec / SLOT_SEC);
  const last = Math.floor(nowSec / SLOT_SEC) - 1;
  const seen = new Set(runs.map((r) => r.slot));
  let missed = 0;
  for (let s = first; s <= last; s++) if (!seen.has(s)) missed++;
  const inclusion = runs.flatMap((r) => [r.transfer.inclusionMs, r.call.inclusionMs]).filter((v): v is number => v != null);
  const rpcMs = runs.map((r) => r.rpc.ms).filter((v): v is number => v != null);
  const baseFees = runs.map((r) => (r.block ? Number(r.block.baseFeeWei) : null)).filter((v): v is number => v != null);
  const blockTimes = runs
    .filter((r) => r.since && r.since.blocks > 0)
    .map((r) => r.since!.seconds / r.since!.blocks);
  const passed = runs.filter((r) => r.ok).length;
  return {
    runs: runs.length,
    passed,
    failed: runs.length - passed,
    /** Slots in the window with no recorded run (cron did not fire, or it crashed before saving). */
    missed,
    passRate: runs.length ? passed / runs.length : null,
    stalled: runs.filter((r) => r.block?.stalled).length,
    inclusionMs: { p50: pct(inclusion, 50), p95: pct(inclusion, 95), max: inclusion.length ? Math.max(...inclusion) : null },
    rpcMs: { p50: pct(rpcMs, 50), p95: pct(rpcMs, 95) },
    baseFeeGwei: {
      min: baseFees.length ? Math.min(...baseFees) / 1e9 : null,
      p50: baseFees.length ? pct(baseFees, 50)! / 1e9 : null,
      max: baseFees.length ? Math.max(...baseFees) / 1e9 : null,
    },
    avgBlockTimeSec: blockTimes.length ? blockTimes.reduce((a, b) => a + b, 0) / blockTimes.length : null,
  };
}

/** One flat row per run (Grafana). */
export function chainBeatRow(r: ChainBeatRecord) {
  return {
    time: r.startedAt * 1000,
    slot: r.slot,
    ok: r.ok ? 1 : 0,
    rpc_ok: r.rpc.ok ? 1 : 0,
    rpc_ms: r.rpc.ms ?? null,
    chain_ok: r.chain.ok ? 1 : 0,
    block: r.block?.number ?? null,
    block_age_sec: r.block?.ageSec ?? null,
    stalled: r.block?.stalled ? 1 : 0,
    base_fee_gwei: r.block ? Number(r.block.baseFeeWei) / 1e9 : null,
    blocks_since_prev: r.since?.blocks ?? null,
    seconds_since_prev: r.since?.seconds ?? null,
    transfer_ok: r.transfer.ok ? 1 : 0,
    transfer_inclusion_ms: r.transfer.inclusionMs ?? null,
    transfer_gas_price_gwei: r.transfer.gasPriceWei ? Number(r.transfer.gasPriceWei) / 1e9 : null,
    transfer_tx: r.transfer.hash ?? "",
    call_ok: r.call.ok ? 1 : 0,
    call_inclusion_ms: r.call.inclusionMs ?? null,
    call_gas_used: r.call.gasUsed ?? null,
    call_gas_price_gwei: r.call.gasPriceWei ? Number(r.call.gasPriceWei) / 1e9 : null,
    readback_ok: r.call.readback ? 1 : 0,
    call_tx: r.call.hash ?? "",
    error: [r.rpc.error, r.chain.error, r.transfer.error && `transfer: ${r.transfer.error}`, r.call.error && `call: ${r.call.error}`]
      .filter(Boolean)
      .join("; "),
  };
}
