import { describe, expect, it } from "vitest";
import { toFunctionSelector } from "viem";
import { createClient } from "genlayer-js";
import {
  DEFAULT_BRADBURY_FEES,
  feesFor,
  GAS_PRICE_CEILING,
  GAS_SPIKE_PREFIX,
  gasSpikeRefusal,
  PRICE_CAP,
  RECEIPT_PRICE_MULTIPLIER,
  withFees,
} from "@/lib/genlayer/fees";
import { bradburyChain } from "@/lib/chains";

function fakeClient() {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    account: { address: "0x1" },
    async deployContract(a: Record<string, unknown>) {
      calls.push({ op: "deploy", ...a });
      return "0xd";
    },
    async writeContract(a: Record<string, unknown>) {
      calls.push({ op: "write", ...a });
      return "0xw";
    },
    async readContract(a: Record<string, unknown>) {
      calls.push({ op: "read", ...a });
      return 1;
    },
  };
}

describe("feesFor", () => {
  it("Bradbury gets the default distribution; Studio is free", () => {
    expect(feesFor("bradbury", {})).toEqual({ distribution: DEFAULT_BRADBURY_FEES });
    expect(feesFor("studio", { BRADBURY_TX_FEES: '{"appealRounds":"1"}' })).toBeNull();
  });

  it("default funds a leader + one rotation, no pre-funded appeal", () => {
    const d = feesFor("bradbury", {})!.distribution;
    expect(d.appealRounds).toBe(0n);
    expect(d.rotations).toEqual([1n]);
    expect(d.executionBudgetPerRound).toBe(25_000_000_000_000_000n);
  });

  it("BRADBURY_TX_FEES overrides fields (as strings or numbers)", () => {
    const d = feesFor("bradbury", {
      BRADBURY_TX_FEES: '{"appealRounds":"1","rotations":["1",1],"executionBudgetPerRound":"10000000000000000"}',
    })!.distribution;
    expect(d).toMatchObject({ appealRounds: 1n, rotations: [1n, 1n], executionBudgetPerRound: 10_000_000_000_000_000n });
    expect(d.leaderTimeunitsAllocation).toBe(600n);
    expect(DEFAULT_BRADBURY_FEES.rotations).toEqual([1n]); // default not mutated
  });

  it("rejects bad overrides loudly", () => {
    expect(() => feesFor("bradbury", { BRADBURY_TX_FEES: "{" })).toThrow(/valid JSON/);
    expect(() => feesFor("bradbury", { BRADBURY_TX_FEES: '{"feeValue":"1"}' })).toThrow(/unknown field/);
    expect(() => feesFor("bradbury", { BRADBURY_TX_FEES: '{"appealRounds":"1"}' })).toThrow(/appealRounds \+ 1/);
    expect(() => feesFor("bradbury", { BRADBURY_TX_FEES: '{"leaderTimeunitsAllocation":"-1"}' })).toThrow(/>= 0/);
  });
});

describe("withFees", () => {
  it("adds fees to every Bradbury deploy and write, never to reads", async () => {
    const c = fakeClient();
    const w = withFees(c, "bradbury", {});
    await w.deployContract({ code: "x", args: [1n] });
    await w.writeContract({ address: "0xa", functionName: "bump", args: [1n], value: 0n });
    await w.readContract({ address: "0xa", functionName: "get_count", args: [] });
    expect(c.calls[0]).toMatchObject({ op: "deploy", fees: { distribution: DEFAULT_BRADBURY_FEES } });
    expect(c.calls[1]).toMatchObject({ op: "write", functionName: "bump", fees: { distribution: DEFAULT_BRADBURY_FEES } });
    expect(c.calls[2]).not.toHaveProperty("fees");
    expect(w.account).toBe(c.account);
  });

  it("a caller's own fees win", async () => {
    const c = fakeClient();
    const own = { distribution: { ...DEFAULT_BRADBURY_FEES, appealRounds: 1n, rotations: [1n, 1n] } };
    await withFees(c, "bradbury", {}).writeContract({ address: "0xa", functionName: "f", fees: own });
    expect(c.calls[0].fees).toBe(own);
  });

  it("skips a submit when the gas price is above the ceiling; sends at or below it", async () => {
    const c = { ...fakeClient(), price: "0x0", async request() { return this.price; } };
    const w = withFees(c, "bradbury", {});
    c.price = "0x" + GAS_PRICE_CEILING.toString(16);
    await w.writeContract({ address: "0xa", functionName: "bump", args: [1n] });
    expect(c.calls).toHaveLength(1);
    c.price = "0x" + (GAS_PRICE_CEILING + 1n).toString(16);
    await expect(w.deployContract({ code: "x", args: [] })).rejects.toThrow(GAS_SPIKE_PREFIX);
    await expect(w.writeContract({ address: "0xa", functionName: "bump", args: [1n] })).rejects.toThrow(/5\.00 gwei ceiling/);
    expect(c.calls).toHaveLength(1); // nothing reached the SDK
  });

  it("Studio clients are returned unchanged", () => {
    const c = fakeClient();
    expect(withFees(c, "studio", {})).toBe(c);
  });
});

// The regression behind every SUBMIT_FAILED "Transaction reverted": genlayer-js
// 0.26 encoded the legacy 5/6-arg addTransaction, which Bradbury's
// ConsensusMainWithFees (Phase 2 and 3) does not have. The SDK must encode the fee-aware
// addTransaction(params) (selector 0x35a251fb) with msg.value = deposit.
describe("Bradbury submission encoding", () => {
  it("sends addTransaction(params) to ConsensusMainWithFees with a non-zero deposit", async () => {
    const FROM = "0xDcA42c83d171811EB1d886e13a07D5776AcA84dd";
    const DEPOSIT = 50_000_000_000_000_000n;
    let sent: { to: string; data: string; value: string } | undefined;
    const fetchStub = async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body));
      const one = (m: { id: number; method: string; params: unknown[] }) => {
        let result: unknown;
        switch (m.method) {
          case "eth_call": // FeeManager.calculateRoundFees
            result = "0x" + DEPOSIT.toString(16).padStart(64, "0");
            break;
          case "eth_getTransactionCount":
            result = "0x0";
            break;
          case "eth_estimateGas":
            result = "0x100000";
            break;
          case "eth_sendTransaction":
            sent = m.params[0] as typeof sent;
            throw new Error("captured");
          default:
            result = "0x1";
        }
        return { jsonrpc: "2.0", id: m.id, result };
      };
      try {
        const out = Array.isArray(body) ? body.map(one) : one(body);
        return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
      } catch {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "stop" } }), {
          headers: { "content-type": "application/json" },
        });
      }
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchStub as typeof fetch;
    try {
      const client = withFees(
        createClient({ chain: bradburyChain, account: { address: FROM, type: "json-rpc" } as never }),
        "bradbury",
        {}
      );
      await client
        .writeContract({ address: "0x66a4bF89E8812Ced84C405c6f0Cb0E35153EBb3F", functionName: "bump", args: [1n], value: 0n })
        .catch(() => undefined);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(sent).toBeDefined();
    expect(sent!.to.toLowerCase()).toBe(bradburyChain.consensusMainContract!.address.toLowerCase());
    expect(sent!.data.slice(0, 10)).toBe("0x35a251fb");
    expect(BigInt(sent!.value)).toBe(DEPOSIT);
    // and not the legacy selectors 0.26 sent
    const legacy = [
      toFunctionSelector("addTransaction(address,address,uint256,uint256,bytes)"),
      toFunctionSelector("addTransaction(address,address,uint256,uint256,bytes,uint256)"),
    ];
    expect(legacy).not.toContain(sent!.data.slice(0, 10));
  });
});

// Tick 723 (2026-12-07, tx 0xf8858dd0…) reverted MaxPriceExceeded(613158224000, 300000000):
// FeeManager prices the receipt at 16 x the tx gas price (38.32 gwei) and the cap was 0.3 gwei.
describe("price caps vs gas-price spikes", () => {
  it("the caps cover 16 x the ceiling with 1.5x room; tick 723's price is skipped, not sent", () => {
    const d = DEFAULT_BRADBURY_FEES;
    expect(d.storageFeeMaxGasPrice).toBe(PRICE_CAP);
    expect(d.receiptFeeMaxGasPrice).toBe(PRICE_CAP);
    expect(PRICE_CAP).toBe(120_000_000_000n);
    expect(GAS_PRICE_CEILING * RECEIPT_PRICE_MULTIPLIER * 3n).toBeLessThanOrEqual(PRICE_CAP * 2n);
    expect(gasSpikeRefusal(10_000_000n)).toBeNull(); // the 0.01 gwei floor
    expect(gasSpikeRefusal(2_000_000_000n)).toBeNull(); // a 2 gwei spike is paid
    expect(gasSpikeRefusal(38_322_389_000n)).toMatch(/^skipped: chain gas price spike: 38\.32 gwei/);
  });
});
