// GenLayer Testnet Chain heartbeat: the plain-EVM L2 (Arbitrum Orbit, chain 4221) that Bradbury and
// Clarke both run on. No GenLayer consensus is involved. Every 5 minutes (/api/cron/chain):
//
//   reads     chain id + genesis hash, latest block (height, age, base fee), RPC latency,
//             blocks produced since the previous run
//   transfer  a 0-value transfer to itself: time from send to receipt, gas price paid
//   call      ChainHeartbeat.beat(slot) (contracts/evm/src/ChainHeartbeat.sol), then lastSlot(me)
//             read back must equal the slot
//
// Signed by the Bradbury scheduler wallet (RELAYER_KEY_BRADBURY, owner decision 2026-12-07). It
// also signs the Bradbury Heartbeat and user jobs on the same chain, so a concurrent send can take
// the same nonce: the cron runs at minutes 2, 7, 12… to stay clear of the :00 tick and the
// 10-minute reconcile. A nonce clash fails that run's tx and is recorded as such.
// Sends at whatever the chain charges (no ceiling): measuring base-fee spikes is part of the job.

export const SLOT_SEC = 300;
/** A latest block older than this means the chain is not producing blocks. */
export const STALL_SEC = 120;
export const RECEIPT_TIMEOUT_MS = 20_000;

export interface TxResult {
  ok: boolean;
  hash?: string;
  /** Building, estimating and sending, until the RPC returned the hash. */
  sendMs?: number;
  /** From the hash to the receipt. */
  inclusionMs?: number;
  block?: number;
  gasUsed?: number;
  /** Wei, as a decimal string (can exceed 2^53). */
  gasPriceWei?: string;
  error?: string;
}

export interface ChainBeatRecord {
  slot: number;
  startedAt: number;
  ok: boolean;
  rpc: { ok: boolean; ms?: number; error?: string };
  chain: { ok: boolean; chainId?: number; error?: string };
  block?: { number: number; timestamp: number; ageSec: number; baseFeeWei: string; stalled: boolean };
  /** Since the previous recorded run. */
  since?: { blocks: number; seconds: number };
  transfer: TxResult;
  call: TxResult & { readback?: boolean };
  durationMs: number;
}

export interface Receipt {
  status: "success" | "reverted";
  blockNumber: bigint;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
}

/** The chain, as the runner sees it (lib/chainbeat/chain.ts; faked in tests). */
export interface ChainIO {
  chainId(): Promise<number>;
  genesisHash(): Promise<string>;
  latestBlock(): Promise<{ number: bigint; timestamp: bigint; baseFeePerGas: bigint | null }>;
  sendTransfer(): Promise<`0x${string}`>;
  sendBeat(slot: bigint): Promise<`0x${string}`>;
  waitReceipt(hash: `0x${string}`, timeoutMs: number): Promise<Receipt>;
  readLastSlot(): Promise<bigint>;
}

export interface ChainBeatStore {
  /** Claims the slot; false when another run already has it. */
  claim(slot: number, startedAt: number): Promise<boolean>;
  save(rec: ChainBeatRecord): Promise<void>;
  /** The latest finished run before `slot`, if any. */
  previous(slot: number): Promise<ChainBeatRecord | null>;
}

export interface ChainBeatDeps {
  io: ChainIO;
  store: ChainBeatStore;
  genesisHash: string;
  chainId: number;
  nowMs?: () => number;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e)).slice(0, 300);

async function sendAndWait(
  io: ChainIO,
  send: () => Promise<`0x${string}`>,
  now: () => number
): Promise<TxResult> {
  const t0 = now();
  let hash: `0x${string}`;
  try {
    hash = await send();
  } catch (e) {
    return { ok: false, sendMs: now() - t0, error: errMsg(e) };
  }
  const t1 = now();
  try {
    const r = await io.waitReceipt(hash, RECEIPT_TIMEOUT_MS);
    return {
      ok: r.status === "success",
      hash,
      sendMs: t1 - t0,
      inclusionMs: now() - t1,
      block: Number(r.blockNumber),
      gasUsed: Number(r.gasUsed),
      gasPriceWei: r.effectiveGasPrice.toString(),
      ...(r.status === "success" ? {} : { error: "reverted" }),
    };
  } catch (e) {
    return { ok: false, hash, sendMs: t1 - t0, error: `no receipt within ${RECEIPT_TIMEOUT_MS / 1000}s: ${errMsg(e)}` };
  }
}

/** One run. Returns null when the slot was already taken. */
export async function runChainBeat(deps: ChainBeatDeps): Promise<ChainBeatRecord | null> {
  const now = deps.nowMs ?? (() => Date.now());
  const t0 = now();
  const startedAt = Math.floor(t0 / 1000);
  const slot = Math.floor(startedAt / SLOT_SEC);
  if (!(await deps.store.claim(slot, startedAt))) return null;
  const { io } = deps;

  const rec: ChainBeatRecord = {
    slot,
    startedAt,
    ok: false,
    rpc: { ok: false },
    chain: { ok: false },
    transfer: { ok: false },
    call: { ok: false },
    durationMs: 0,
  };

  // Reads. The latest block doubles as the RPC latency probe.
  try {
    const r0 = now();
    const b = await io.latestBlock();
    rec.rpc = { ok: true, ms: now() - r0 };
    const ageSec = Math.max(0, startedAt - Number(b.timestamp));
    rec.block = {
      number: Number(b.number),
      timestamp: Number(b.timestamp),
      ageSec,
      baseFeeWei: (b.baseFeePerGas ?? 0n).toString(),
      stalled: ageSec > STALL_SEC,
    };
  } catch (e) {
    rec.rpc = { ok: false, error: errMsg(e) };
  }
  try {
    const [id, genesis] = await Promise.all([io.chainId(), io.genesisHash()]);
    const ok = id === deps.chainId && genesis.toLowerCase() === deps.genesisHash.toLowerCase();
    rec.chain = ok ? { ok, chainId: id } : { ok, chainId: id, error: `unexpected chain: id ${id}, genesis ${genesis}` };
  } catch (e) {
    rec.chain = { ok: false, error: errMsg(e) };
  }
  const prev = await deps.store.previous(slot).catch(() => null);
  if (prev?.block && rec.block) {
    rec.since = { blocks: rec.block.number - prev.block.number, seconds: rec.block.timestamp - prev.block.timestamp };
  }

  // Writes, one after the other (one signer, consecutive nonces). Never on the wrong chain.
  if (rec.chain.ok) {
    rec.transfer = await sendAndWait(io, () => io.sendTransfer(), now);
    rec.call = await sendAndWait(io, () => io.sendBeat(BigInt(slot)), now);
    if (rec.call.ok) {
      try {
        rec.call.readback = (await io.readLastSlot()) === BigInt(slot);
        if (!rec.call.readback) rec.call.error = "lastSlot read back does not match the slot written";
      } catch (e) {
        rec.call.readback = false;
        rec.call.error = `read back failed: ${errMsg(e)}`;
      }
    }
  } else {
    rec.transfer.error = rec.call.error = "not sent: chain check failed";
  }

  rec.ok =
    rec.rpc.ok && rec.chain.ok && !rec.block?.stalled && rec.transfer.ok && rec.call.ok && rec.call.readback === true;
  rec.durationMs = now() - t0;
  await deps.store.save(rec);
  return rec;
}
