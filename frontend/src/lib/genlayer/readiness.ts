// Server-only, read-only: is a consensus deployment ready for GenLayer transactions?
//
// Everything here is an EVM-layer read (chain RPC) plus one node read (gen_syncing). It signs
// nothing and sends nothing, so it is safe before a deployment's overlay opens (Clarke opened at
// epoch 1; epoch 2 on 2026-12-11). A Clarke Heartbeat must call assertOverlayOpen() before it submits
// anything: `overlayFromEpoch` is checked against the live Staking.epoch(), never assumed.
//
// Not wired to any route or cron yet.

import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import type { Deployment } from "../chains";

type Fetch = typeof globalThis.fetch;

const STAKING_ABI = parseAbi(["function epoch() view returns (uint256)"]);

export interface Readiness {
  deployment: string;
  /** Chain RPC answers with the expected chain id and genesis hash. */
  chainOk: boolean;
  block: number | null;
  /** The GenLayer node's own sync view, or the error it answered with. */
  node: { syncedBlock: number; blocksBehind: number } | { error: string };
  epoch: number | null;
  /** True once `epoch >= overlayFromEpoch`: GenLayer transactions may be sent. */
  overlayOpen: boolean;
  errors: string[];
}

async function rpc(f: Fetch, url: string, method: string, params: unknown[], timeoutMs: number): Promise<unknown> {
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string } };
  if (body.error) throw new Error(`${method}: ${body.error.code ?? ""} ${body.error.message ?? "error"}`.trim());
  return body.result;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const hexNum = (v: unknown) => Number(BigInt(v as string));

/** True when `epoch` allows GenLayer transactions on `d`. */
export function overlayOpenAt(d: Pick<Deployment, "overlayFromEpoch">, epoch: number | null): boolean {
  if (d.overlayFromEpoch === undefined) return true;
  return epoch !== null && epoch >= d.overlayFromEpoch;
}

export async function readEpoch(d: Deployment, f: Fetch = fetch, timeoutMs = 15_000): Promise<number> {
  const data = encodeFunctionData({ abi: STAKING_ABI, functionName: "epoch" });
  const out = await rpc(f, d.chainRpc, "eth_call", [{ to: d.contracts.staking, data }, "latest"], timeoutMs);
  return Number(decodeFunctionResult({ abi: STAKING_ABI, functionName: "epoch", data: out as `0x${string}` }));
}

/** Throws unless the live epoch has opened the deployment's overlay. Call before any GenLayer tx. */
export async function assertOverlayOpen(d: Deployment, f: Fetch = fetch): Promise<void> {
  if (d.overlayFromEpoch === undefined) return;
  const epoch = await readEpoch(d, f);
  if (!overlayOpenAt(d, epoch)) {
    throw new Error(`${d.name}: epoch ${epoch}, GenLayer transactions open at epoch ${d.overlayFromEpoch}`);
  }
}

export async function readiness(d: Deployment, f: Fetch = fetch, timeoutMs = 15_000): Promise<Readiness> {
  const errors: string[] = [];
  const [chainId, genesis, block, sync, epoch] = await Promise.allSettled([
    rpc(f, d.chainRpc, "eth_chainId", [], timeoutMs),
    rpc(f, d.chainRpc, "eth_getBlockByNumber", ["0x0", false], timeoutMs),
    rpc(f, d.chainRpc, "eth_blockNumber", [], timeoutMs),
    rpc(f, d.genlayerRpc, "gen_syncing", [], timeoutMs),
    readEpoch(d, f, timeoutMs),
  ]);
  const val = <T>(r: PromiseSettledResult<T>, what: string): T | null => {
    if (r.status === "fulfilled") return r.value;
    errors.push(`${what}: ${msg(r.reason)}`);
    return null;
  };

  const id = val(chainId, "chain id");
  const g = val(genesis, "genesis") as { hash?: string } | null;
  const chainOk =
    id !== null && hexNum(id) === d.chainId && g?.hash?.toLowerCase() === d.genesisHash.toLowerCase();
  if (id !== null && g && !chainOk) errors.push(`chain mismatch: id ${hexNum(id)}, genesis ${g.hash}`);

  const b = val(block, "block");
  const s = val(sync, "node") as { syncedBlock?: string; blocksBehind?: number } | null;
  const node =
    s && s.syncedBlock !== undefined
      ? { syncedBlock: hexNum(s.syncedBlock), blocksBehind: Number(s.blocksBehind ?? 0) }
      : { error: errors.find((e) => e.startsWith("node:")) ?? "node: no answer" };
  const e = val(epoch, "epoch");

  return {
    deployment: d.name,
    chainOk,
    block: b === null ? null : hexNum(b),
    node,
    epoch: e,
    overlayOpen: overlayOpenAt(d, e),
    errors,
  };
}
