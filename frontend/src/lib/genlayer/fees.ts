// Fee deposit for every Bradbury transaction.
//
// Bradbury's ConsensusMainWithFees (Phase 2 and Phase 3 alike) takes
// addTransaction(params) with a fee distribution and a non-zero msg.value
// (the deposit); a tx without one reverts (FeeValueMustBeNonZero).
// genlayer-js >= 2.0 encodes that call and, given a distribution without
// feeValue, computes the deposit itself with
// FeeManager.calculateRoundFees(distribution, validators). We pass the
// distribution only, so the deposit always matches what the chain charges.
//
// Default (checked against the live Phase 3 FeeManager on 2026-11-25; the
// quote is the same as Phase 2's): one funded leader rotation, no pre-funded
// appeal, 0.025 GEN execution budget per round => ~0.05 GEN deposit per tx.
// Unused budget is refunded at finalization. The Heartbeat's every-5th-tick
// appeal pays its own charge (appealTransaction).
//
// Override any field with BRADBURY_TX_FEES, a JSON object, e.g.
//   BRADBURY_TX_FEES='{"appealRounds":"1","rotations":["1","1"]}'   (~0.125 GEN)
// Studio is free: no fees there.

import type { NetworkKey } from "../chains";

export interface FeesDistribution {
  leaderTimeunitsAllocation: bigint;
  validatorTimeunitsAllocation: bigint;
  appealRounds: bigint;
  executionBudgetPerRound: bigint;
  rotations: bigint[];
  maxPriceGenPerTimeUnit: bigint;
  storageFeeMaxGasPrice: bigint;
  receiptFeeMaxGasPrice: bigint;
}

export const DEFAULT_BRADBURY_FEES: FeesDistribution = {
  leaderTimeunitsAllocation: 600n,
  validatorTimeunitsAllocation: 600n,
  appealRounds: 0n,
  executionBudgetPerRound: 25_000_000_000_000_000n, // 0.025 GEN
  rotations: [1n],
  maxPriceGenPerTimeUnit: 2n,
  // See PRICE_CAP below: 120 gwei, was 0.3 gwei until 2026-12-07.
  storageFeeMaxGasPrice: 120_000_000_000n,
  receiptFeeMaxGasPrice: 120_000_000_000n,
};

// Gas-price spikes (2026-12-07). Chain 4221's base fee sits at its 0.01 gwei floor but climbs to
// 1-74 gwei while the consensus/node team load-tests the chain (Arbitrum speed limit 7M gas/s;
// infra: expected, no cap coming). Two things broke during spikes:
//  - FeeManager (useChainDerivedReceiptPrice) prices the receipt at 16 x the tx's gas price
//    (FeeManager 0x31dc6249() = 16) and addTransaction reverts MaxPriceExceeded(price, cap) when
//    that exceeds storageFeeMaxGasPrice / receiptFeeMaxGasPrice. At the old 0.3 gwei caps every
//    tx above 0.01875 gwei reverted (tick 723, 0xf8858dd0…: MaxPriceExceeded(613 gwei, 0.3 gwei)).
//  - The tx's gas price had no headroom over the base fee (rpcRoute.ts now adds 25%).
// The caps do not change the deposit (calculateRoundFees quotes 0.05 GEN at 0.3 and at 120 gwei
// alike), and the receipt is paid from the 0.025 GEN execution budget, refunded if unused. A
// receipt (~248k gas) costs 248k x 16 x the gas price: 0.02 GEN at 5 gwei, about the budget. So
// above GAS_PRICE_CEILING a submit is skipped, not sent; up to it the caps leave 1.5x room for
// the price to rise between our read and the SDK's own.

/** Above this gas price (wei, headroom included) a Bradbury submit is skipped. */
export const GAS_PRICE_CEILING = 5_000_000_000n; // 5 gwei
/** FeeManager's receipt price = this x the tx gas price (0x31dc6249(), read 2026-12-07). */
export const RECEIPT_PRICE_MULTIPLIER = 16n;
export const PRICE_CAP = (GAS_PRICE_CEILING * RECEIPT_PRICE_MULTIPLIER * 3n) / 2n; // 120 gwei

export const GAS_SPIKE_PREFIX = "skipped: chain gas price spike";

/** Why a submit at `gasPrice` (wei) is skipped, or null to send it. */
export function gasSpikeRefusal(gasPrice: bigint, ceiling: bigint = GAS_PRICE_CEILING): string | null {
  if (gasPrice <= ceiling) return null;
  const gwei = (w: bigint) => (Number(w) / 1e9).toFixed(2);
  return `${GAS_SPIKE_PREFIX}: ${gwei(gasPrice)} gwei is above the ${gwei(ceiling)} gwei ceiling; not sent`;
}

type Env = Record<string, string | undefined>;

function uint(v: unknown, name: string): bigint {
  const n = typeof v === "bigint" ? v : BigInt(String(v));
  if (n < 0n) throw new Error(`BRADBURY_TX_FEES.${name} must be >= 0`);
  return n;
}

/**
 * The fee distribution for a network's txs; null where txs are free (Studio). Clarke takes
 * Bradbury's (same chain, same FeeManager ABI; BRADBURY_TX_FEES applies to both).
 */
export function feesFor(n: NetworkKey, env: Env = process.env): { distribution: FeesDistribution } | null {
  if (n === "studio") return null;
  const d: FeesDistribution = { ...DEFAULT_BRADBURY_FEES, rotations: [...DEFAULT_BRADBURY_FEES.rotations] };
  const raw = env.BRADBURY_TX_FEES?.trim();
  if (raw) {
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(raw);
    } catch {
      throw new Error("BRADBURY_TX_FEES is not valid JSON");
    }
    for (const [k, v] of Object.entries(o)) {
      if (k === "rotations") {
        if (!Array.isArray(v) || !v.length) throw new Error("BRADBURY_TX_FEES.rotations must be a non-empty array");
        d.rotations = v.map((x) => uint(x, k));
      } else if (k in d) {
        (d as unknown as Record<string, bigint>)[k] = uint(v, k);
      } else {
        throw new Error(`BRADBURY_TX_FEES has unknown field "${k}"`);
      }
    }
  }
  if (d.rotations.length !== Number(d.appealRounds) + 1) {
    throw new Error("BRADBURY_TX_FEES: rotations needs appealRounds + 1 entries");
  }
  return { distribution: d };
}

interface Submitter {
  deployContract(a: Record<string, unknown>): Promise<unknown>;
  writeContract(a: Record<string, unknown>): Promise<unknown>;
  request?(a: { method: string; params?: unknown[] }): Promise<unknown>;
}

/**
 * Wrap a genlayer-js client so every deploy and write carries the network's
 * fee distribution (unless the caller passes its own), and is skipped during
 * a gas-price spike (gasSpikeRefusal). Reads, getTransaction and appeals pass
 * through untouched.
 */
export function withFees<C extends Submitter>(client: C, n: NetworkKey, env: Env = process.env): C {
  const fees = feesFor(n, env);
  if (!fees) return client;
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "deployContract" || prop === "writeContract") {
        return async (a: Record<string, unknown>) => {
          // The same eth_gasPrice the SDK signs with (headroom from rpcRoute.ts included).
          if (target.request) {
            const refusal = gasSpikeRefusal(BigInt((await target.request({ method: "eth_gasPrice" })) as string));
            if (refusal) throw new Error(refusal);
          }
          return target[prop]({ fees, ...a });
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
