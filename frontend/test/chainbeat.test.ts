// GenLayer Testnet Chain heartbeat: runner + summary with a fake chain. Nothing leaves the process.

import { describe, expect, it } from "vitest";
import { runChainBeat, SLOT_SEC, STALL_SEC, type ChainBeatRecord, type ChainIO, type Receipt } from "@/lib/chainbeat/runner";
import { chainBeatRow, summarizeChainBeats } from "@/lib/chainbeat/summary";
import { MIGRATION_015, MIGRATION_015_SQL } from "@/lib/chainbeat/store";
import { readFileSync } from "node:fs";
import path from "node:path";

const GENESIS = "0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4";
const NOW_MS = 1_796_652_120_000; // a :02 slot
const SLOT = Math.floor(NOW_MS / 1000 / SLOT_SEC);

function memStore(prev: ChainBeatRecord | null = null) {
  const claimed = new Set<number>();
  const saved: ChainBeatRecord[] = [];
  return {
    saved,
    async claim(slot: number) {
      if (claimed.has(slot)) return false;
      claimed.add(slot);
      return true;
    },
    async save(r: ChainBeatRecord) {
      saved.push(r);
    },
    async previous() {
      return prev;
    },
  };
}

const ok: Receipt = { status: "success", blockNumber: 900_001n, gasUsed: 21_000n, effectiveGasPrice: 10_000_000n };

function fakeIO(over: Partial<ChainIO> = {}): ChainIO & { sent: string[]; slot: bigint } {
  const io: ChainIO & { sent: string[]; slot: bigint } = {
    sent: [] as string[],
    slot: 0n,
    chainId: async () => 4221,
    genesisHash: async () => GENESIS,
    latestBlock: async () => ({ number: 900_000n, timestamp: BigInt(NOW_MS / 1000 - 1), baseFeePerGas: 10_000_000n }),
    sendTransfer: async () => {
      io.sent.push("transfer");
      return "0xaa" as `0x${string}`;
    },
    sendBeat: async (slot: bigint) => {
      io.sent.push("beat");
      io.slot = slot;
      return "0xbb" as `0x${string}`;
    },
    waitReceipt: async () => ok,
    readLastSlot: async (): Promise<bigint> => io.slot,
    ...over,
  };
  return io;
}

const deps = (io: ChainIO, store = memStore()) => ({ io, store, chainId: 4221, genesisHash: GENESIS, nowMs: () => NOW_MS });

describe("runChainBeat", () => {
  it("healthy chain: reads, transfer, beat + read back, all recorded", async () => {
    const io = fakeIO();
    const store = memStore();
    const r = await runChainBeat(deps(io, store));
    expect(io.sent).toEqual(["transfer", "beat"]);
    expect(r).toMatchObject({
      slot: SLOT,
      ok: true,
      rpc: { ok: true },
      chain: { ok: true, chainId: 4221 },
      block: { number: 900_000, ageSec: 1, baseFeeWei: "10000000", stalled: false },
      transfer: { ok: true, hash: "0xaa", gasPriceWei: "10000000", gasUsed: 21000 },
      call: { ok: true, hash: "0xbb", readback: true },
    });
    expect(store.saved).toEqual([r]);
  });

  it("runs a slot once", async () => {
    const store = memStore();
    expect(await runChainBeat(deps(fakeIO(), store))).not.toBeNull();
    expect(await runChainBeat(deps(fakeIO(), store))).toBeNull();
  });

  it("blocks since the previous run", async () => {
    const prev = { block: { number: 899_700, timestamp: NOW_MS / 1000 - 301 } } as ChainBeatRecord;
    const r = await runChainBeat(deps(fakeIO(), memStore(prev)));
    expect(r!.since).toEqual({ blocks: 300, seconds: 300 });
  });

  it("a stalled chain fails the run even if txs get in", async () => {
    const io = fakeIO({ latestBlock: async () => ({ number: 1n, timestamp: BigInt(NOW_MS / 1000 - STALL_SEC - 1), baseFeePerGas: 1n }) });
    const r = await runChainBeat(deps(io));
    expect(r!.block!.stalled).toBe(true);
    expect(r!.ok).toBe(false);
  });

  it("another chain: nothing is sent", async () => {
    const io = fakeIO({ genesisHash: async () => "0xdead" });
    const r = await runChainBeat(deps(io));
    expect(io.sent).toEqual([]);
    expect(r).toMatchObject({ ok: false, chain: { ok: false }, transfer: { error: "not sent: chain check failed" } });
  });

  it("a failed send, a revert, a missing receipt and a wrong read back are each recorded", async () => {
    const sendFail = await runChainBeat(deps(fakeIO({ sendTransfer: async () => { throw new Error("nonce too low\nmore"); } })));
    expect(sendFail).toMatchObject({ ok: false, transfer: { ok: false, error: "nonce too low" }, call: { ok: true } });

    const reverted = await runChainBeat(deps(fakeIO({ waitReceipt: async () => ({ ...ok, status: "reverted" }) })));
    expect(reverted).toMatchObject({ ok: false, transfer: { ok: false, error: "reverted" } });
    expect(reverted!.call.readback).toBeUndefined(); // no read back after a failed call

    const lost = await runChainBeat(deps(fakeIO({ waitReceipt: async () => { throw new Error("timed out"); } })));
    expect(lost!.transfer).toMatchObject({ ok: false, hash: "0xaa", error: expect.stringMatching(/^no receipt within 20s/) });

    const wrong = await runChainBeat(deps(fakeIO({ readLastSlot: async () => 1n })));
    expect(wrong).toMatchObject({ ok: false, call: { ok: true, readback: false } });
  });

  it("an RPC that does not answer fails the run", async () => {
    const r = await runChainBeat(deps(fakeIO({ latestBlock: async () => { throw new Error("HTTP 429"); } })));
    expect(r).toMatchObject({ ok: false, rpc: { ok: false, error: "HTTP 429" } });
  });
});

describe("summary", () => {
  it("counts passes, fails and missed slots; flat rows for Grafana", async () => {
    const a = (await runChainBeat(deps(fakeIO())))!;
    const b = { ...a, slot: a.slot + 1, startedAt: a.startedAt + SLOT_SEC, ok: false, transfer: { ok: false, error: "x" } };
    const s = summarizeChainBeats([a, b], a.startedAt - 4 * SLOT_SEC, a.startedAt + SLOT_SEC + 1);
    expect(s).toMatchObject({ runs: 2, passed: 1, failed: 1, missed: 3, passRate: 0.5, baseFeeGwei: { max: 0.01 } });
    expect(chainBeatRow(b)).toMatchObject({ ok: 0, transfer_ok: 0, call_ok: 1, base_fee_gwei: 0.01, error: "transfer: x" });
  });
});

describe("migration 015 inlined for the cron", () => {
  it("matches migrations/015_chain_heartbeat.sql, comments aside", () => {
    const strip = (sql: string) =>
      sql.split("\n").map((l) => l.replace(/--.*$/, "").replace(/\s+/g, " ").trim()).filter(Boolean).join(" ");
    const file = readFileSync(path.join(__dirname, "..", "migrations", MIGRATION_015), "utf8");
    expect(strip(MIGRATION_015_SQL)).toBe(strip(file));
  });
});
