// Per-network clients for the job executor, from the explicit chain config
// in lib/chains.ts (Bradbury = the current deployment's address overrides, never the
// genlayer-js defaults).
//
//   genlayer  genlayer-js client: deploy / write / read (Bradbury: 2.x, txs
//             carry the fee deposit, lib/genlayer/fees.ts; Studio: 1.x,
//             legacy addTransaction, lib/genlayer/studio.ts), signed by that
//             network's relayer key (lib/signer.ts: RELAYER_KEY_STUDIO /
//             RELAYER_KEY_BRADBURY; Clarke: RELAYER_KEY_CLARKE, else the Bradbury key);
//             the Heartbeat signs with the same key
//   evm       viem on the Bradbury chain RPC: the UptimePool contract

import { createAccount, createClient } from "genlayer-js";
import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BRADBURY, CHAINS, CLARKE } from "@/lib/chains";
import { signingKey } from "@/lib/signer";
import { withFees } from "@/lib/genlayer/fees";
import { routeDeployment } from "@/lib/genlayer/rpcRoute";
import { studioClient } from "@/lib/genlayer/studio";
import type { Network } from "./types";

// The slice of genlayer-js the executor uses (fakeable in tests).
export interface ChainClient {
  deployContract(a: { code: string; args?: unknown[] }): Promise<`0x${string}`>;
  writeContract(a: { address: `0x${string}`; functionName: string; args?: unknown[]; value: bigint }): Promise<unknown>;
  readContract(a: { address: `0x${string}`; functionName: string; args?: unknown[] }): Promise<unknown>;
  getTransaction(a: { hash: `0x${string}` }): Promise<ChainTx>;
  // Appeals on failure (genlayer-js 2.x, Bradbury and Clarke); absent = the network has none.
  getMinAppealBond?(a: { txId: `0x${string}` }): Promise<bigint>;
  appealTransaction?(a: { txId: `0x${string}`; value: bigint }): Promise<unknown>;
}

export interface ChainTx {
  statusName?: string;
  status?: string | number;
  createdTimestamp?: string;
  lastVoteTimestamp?: string;
  numOfRounds?: string;
  txExecutionResultName?: string;
  // What consensus decided: a FINALIZED tx can still be NO_MAJORITY (spec.ts consensusOutcome).
  resultName?: string;
  lifecycle?: { state?: string; outcome?: string };
  recipient?: string;
  to_address?: string;
  txDataDecoded?: { contractAddress?: string };
  lastRound?: { validatorVotesName?: string[] };
  [k: string]: unknown;
}

export function relayerKey(n: Network): `0x${string}` | null {
  return signingKey(n);
}

export function relayerAddress(n: Network): string | null {
  const k = relayerKey(n);
  try {
    return k ? privateKeyToAccount(k).address : null;
  } catch {
    return null; // malformed key: report "not configured", never the value
  }
}

export function genlayerClient(n: Network): ChainClient {
  const key = relayerKey(n);
  if (!key) throw new Error(`relayer key for ${n} not configured`);
  // Studio: genlayer-js 1.x, the legacy addTransaction hosted Studio decodes,
  // no fees (lib/genlayer/studio.ts).
  if (n === "studio") return studioClient(key) as unknown as ChainClient;
  // Signed txs, fee quotes and gas estimates go to the chain RPC; gen_* stays on the node (rpcRoute.ts).
  routeDeployment(n === "clarke" ? CLARKE : BRADBURY);
  // Bradbury and Clarke deploys/writes carry the fee deposit (lib/genlayer/fees.ts).
  return withFees(createClient({ chain: CHAINS[n].chain, account: createAccount(key) }), n) as unknown as ChainClient;
}

/** A keyless client for reads and getTransaction (verifying a visitor's "Run now" txs). */
export function readerClient(n: Network): Pick<ChainClient, "getTransaction" | "readContract"> {
  if (n === "studio") return studioClient() as unknown as ChainClient;
  routeDeployment(n === "clarke" ? CLARKE : BRADBURY); // eth_* (ConsensusData reads) on the chain RPC (rpcRoute.ts)
  return createClient({ chain: CHAINS[n].chain }) as unknown as ChainClient;
}

export const BRADBURY_EVM = defineChain({
  id: BRADBURY.chainId,
  name: "GenLayer Testnet Bradbury",
  nativeCurrency: { name: "GEN", symbol: "GEN", decimals: 18 },
  rpcUrls: { default: { http: [BRADBURY.chainRpc] } },
  blockExplorers: { default: { name: "Bradbury scan", url: BRADBURY.chainExplorer } },
  testnet: true,
});

function evmTransport() {
  return http(process.env.BRADBURY_EVM_RPC?.trim() || undefined);
}

export function bradburyPublicClient() {
  return createPublicClient({ chain: BRADBURY_EVM, transport: evmTransport() });
}

export function bradburyRelayerWallet() {
  const key = relayerKey("bradbury");
  if (!key) throw new Error("relayer key for bradbury not configured");
  return createWalletClient({ chain: BRADBURY_EVM, account: privateKeyToAccount(key), transport: evmTransport() });
}
