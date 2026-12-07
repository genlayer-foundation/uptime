// Server-only: the GenLayer Testnet Chain (chain 4221) through viem, for the chain heartbeat.
// Talks only to the chain RPC (rpc.testnet-chain.genlayer.com, the same for Bradbury and Clarke),
// never to a GenLayer node.

import { createPublicClient, createWalletClient, defineChain, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BRADBURY } from "@/lib/chains";
import type { ChainIO } from "./runner";

/** ChainHeartbeat (contracts/evm/src/ChainHeartbeat.sol), deployed 2026-12-07 at block 895564. */
export const CHAIN_HEARTBEAT_CONTRACT: `0x${string}` = "0x20c5CF9873642fDd50944dd924bC3AbB21BBaF5d";

export const CHAIN_HEARTBEAT_ABI = parseAbi([
  "function beat(uint256 slot)",
  "function lastSlot(address) view returns (uint256)",
  "function beats(address) view returns (uint256)",
  "event Beat(address indexed sender, uint256 indexed slot, uint256 count)",
]);

/** The L2 itself: shared by every consensus deployment on it. */
export const TESTNET_CHAIN = {
  name: "GenLayer Testnet Chain",
  chainId: BRADBURY.chainId,
  genesisHash: BRADBURY.genesisHash,
  rpc: process.env.TESTNET_CHAIN_RPC?.trim() || BRADBURY.chainRpc,
  explorer: BRADBURY.chainExplorer,
};

const chain = defineChain({
  id: TESTNET_CHAIN.chainId,
  name: TESTNET_CHAIN.name,
  nativeCurrency: { name: "GEN", symbol: "GEN", decimals: 18 },
  rpcUrls: { default: { http: [TESTNET_CHAIN.rpc] } },
});

export function chainIO(privateKey: `0x${string}`): ChainIO & { address: `0x${string}` } {
  const account = privateKeyToAccount(privateKey);
  // Reads retry (viem's default backoff); sends never do.
  const pub = createPublicClient({ chain, transport: http(TESTNET_CHAIN.rpc, { timeout: 15_000 }) });
  const wallet = createWalletClient({ chain, account, transport: http(TESTNET_CHAIN.rpc, { retryCount: 0, timeout: 15_000 }) });
  return {
    address: account.address,
    chainId: () => pub.getChainId(),
    genesisHash: async () => (await pub.getBlock({ blockNumber: 0n })).hash,
    latestBlock: async () => {
      const b = await pub.getBlock();
      return { number: b.number, timestamp: b.timestamp, baseFeePerGas: b.baseFeePerGas ?? null };
    },
    sendTransfer: () => wallet.sendTransaction({ to: account.address, value: 0n }),
    sendBeat: (slot) =>
      wallet.writeContract({ address: CHAIN_HEARTBEAT_CONTRACT, abi: CHAIN_HEARTBEAT_ABI, functionName: "beat", args: [slot] }),
    waitReceipt: async (hash, timeoutMs) => {
      const r = await pub.waitForTransactionReceipt({ hash, timeout: timeoutMs, pollingInterval: 250 });
      return { status: r.status, blockNumber: r.blockNumber, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice };
    },
    readLastSlot: () =>
      pub.readContract({ address: CHAIN_HEARTBEAT_CONTRACT, abi: CHAIN_HEARTBEAT_ABI, functionName: "lastSlot", args: [account.address] }),
  };
}
