// Clarke config + the read-only readiness check, with a stubbed RPC: nothing leaves the process.

import { describe, expect, it } from "vitest";
import { encodeAbiParameters } from "viem";
import { BRADBURY, CLARKE, clarkeChain } from "@/lib/chains";
import { assertOverlayOpen, overlayOpenAt, readiness } from "@/lib/genlayer/readiness";

type Answers = Record<string, unknown | ((url: string) => unknown)>;

function stub(answers: Answers, calls: { url: string; method: string }[] = []) {
  return (async (url: string, init?: { body?: string }) => {
    const { id, method } = JSON.parse(String(init?.body));
    calls.push({ url, method });
    const a = answers[method];
    const out = typeof a === "function" ? a(url) : a;
    const body = out instanceof Error ? { jsonrpc: "2.0", id, error: { code: -32601, message: out.message } } : { jsonrpc: "2.0", id, result: out };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

const epochWord = (n: number) => encodeAbiParameters([{ type: "uint256" }], [BigInt(n)]);

const healthy = (epoch: number): Answers => ({
  eth_chainId: "0x107d",
  eth_getBlockByNumber: { hash: CLARKE.genesisHash },
  eth_blockNumber: "0xd6b05",
  gen_syncing: { syncedBlock: "0xd6b04", latestBlock: "0xd6b05", blocksBehind: 1 },
  eth_call: epochWord(epoch),
});

describe("Clarke deployment", () => {
  it("shares Bradbury's chain but none of its consensus contracts", () => {
    expect(CLARKE.chainId).toBe(BRADBURY.chainId);
    expect(CLARKE.genesisHash).toBe(BRADBURY.genesisHash);
    expect(CLARKE.chainRpc).toBe(BRADBURY.chainRpc);
    const p3 = new Set(Object.values(BRADBURY.contracts).map((a) => a.toLowerCase()));
    for (const a of Object.values(CLARKE.contracts)) expect(p3.has(a.toLowerCase())).toBe(false);
  });

  it("has its own node RPC; sends and eth_* reads go to the chain RPC", () => {
    expect(CLARKE.genlayerRpc).toBe("https://rpc.clarke.genlayer.com");
    expect(CLARKE.ethRpc).toBe(CLARKE.chainRpc);
    expect(clarkeChain.rpcUrls.default.http).toEqual([CLARKE.genlayerRpc]);
    expect(clarkeChain.consensusMainContract?.address).toBe(CLARKE.contracts.consensusMain);
  });

  it("keeps the overlay closed until epoch 1", () => {
    expect(CLARKE.overlayFromEpoch).toBe(1);
    expect(overlayOpenAt(CLARKE, 0)).toBe(false);
    expect(overlayOpenAt(CLARKE, null)).toBe(false);
    expect(overlayOpenAt(CLARKE, 1)).toBe(true);
    expect(overlayOpenAt(BRADBURY, null)).toBe(true); // Phase 3 has no gate
  });
});

describe("readiness", () => {
  it("epoch 0: chain and node fine, overlay closed; reads only", async () => {
    const calls: { url: string; method: string }[] = [];
    const r = await readiness(CLARKE, stub(healthy(0), calls));
    expect(r).toMatchObject({ chainOk: true, block: 0xd6b05, node: { syncedBlock: 0xd6b04, blocksBehind: 1 }, epoch: 0, overlayOpen: false, errors: [] });
    expect(calls.find((c) => c.method === "gen_syncing")?.url).toBe(CLARKE.genlayerRpc);
    for (const c of calls.filter((c) => c.method.startsWith("eth_"))) expect(c.url).toBe(CLARKE.chainRpc);
    expect(calls.some((c) => /send/i.test(c.method))).toBe(false);
  });

  it("epoch 1 opens the overlay", async () => {
    expect((await readiness(CLARKE, stub(healthy(1)))).overlayOpen).toBe(true);
    await expect(assertOverlayOpen(CLARKE, stub(healthy(1)))).resolves.toBeUndefined();
  });

  it("assertOverlayOpen refuses during epoch 0", async () => {
    await expect(assertOverlayOpen(CLARKE, stub(healthy(0)))).rejects.toThrow(/epoch 0.*epoch 1/);
  });

  it("flags another chain and a silent node; an unreadable epoch keeps the overlay closed", async () => {
    const r = await readiness(
      CLARKE,
      stub({ ...healthy(1), eth_getBlockByNumber: { hash: "0xdead" }, gen_syncing: new Error("method not found"), eth_call: new Error("boom") })
    );
    expect(r.chainOk).toBe(false);
    expect(r.node).toEqual({ error: expect.stringMatching(/^node:.*method not found/) });
    expect(r.epoch).toBeNull();
    expect(r.overlayOpen).toBe(false);
    expect(r.errors.some((e) => e.startsWith("chain mismatch"))).toBe(true);
  });
});
