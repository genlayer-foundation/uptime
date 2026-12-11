// Explicit per-network chain config. Import THIS instead of the genlayer-js defaults:
//
//   import { CHAINS } from "@/lib/chains";      // or "../chains" from src/lib/genlayer/
//   createClient({ chain: CHAINS.bradbury.chain, account });
//
// Bradbury is one rollup (Arbitrum Orbit / Conduit, chain 4221) that has carried several
// consensus deployments: Phase 2, Phantom Bradbury, Phase 3. They share the chain id, the
// chain RPC, the explorer and native GEN, and are told apart ONLY by contract address. So a
// deployment is one object below, `BRADBURY` names the one this app talks to, and nothing
// else in the app names a phase. Moving to the next deployment (or adding a second network
// such as Clarke) is a new object here, not a rename across the app.
//
// Phase 3 sources, all checked 2026-11-25:
//  - genlayerlabs/genlayer-networks bradbury-phase-3/testnet_deployments.json
//    (key genlayerOrbitTestnet.deployment_bradbury_phase_3; consensus release v0.6.0,
//    genlayerlabs/genlayer-consensus@8805afba): every address below is copied from it
//  - bradbury-phase-3/abi vs bradbury-phase-2/abi: addTransaction(params) (0x35a251fb),
//    submitAppeal, FeeManager.calculateRoundFees, ConsensusData, Appeals are unchanged
//  - the live chain: code at each address, and calculateRoundFees on the Phase 3 FeeManager
//    quotes the same deposit as Phase 2 did for the default distribution (lib/genlayer/fees.ts)
//
// genlayer-js is pinned at 2.0.0-rc.2, whose own testnetBradbury carries the PHASE 2 addresses
// (2.1.0 is the first release with Phase 3's). The override below replaces every address the
// SDK uses, and the ABIs the app calls are the same in both, so the pin stays.
//
// GenLayer node RPC: `gen_*` calls (readContract, schemas, gen_call) need a GenLayer node that
// tracks THIS deployment. The chain RPC serves none of them, and a node following another
// deployment answers for the same chain id with that deployment's contracts. Phase 3's node is
// https://rpc.bradbury.genlayer.com (checked 2026-11-25: it resolves Phase 3 transactions and
// contracts and has no code for Phase 2's; the older rpc-bradbury.genlayer.com, hyphen, still
// tracks Phase 2). NEXT_PUBLIC_BRADBURY_GENLAYER_RPC overrides it.
//
// That node answers eth_sendRawTransaction "method not found", and its eth_* pass-through is slow
// and intermittently answers -32603 "Internal error" (2026-11-26). So `ethRpc` names where every
// eth_* call goes instead (the chain RPC), sends and reads alike; only gen_* stays on the node.
// lib/genlayer/rpcRoute.ts does the split server-side. Browser wallets send through their own RPC
// (components/jobs/wallet.ts adds the chain RPC).

import { localnet, studionet, testnetBradbury } from "genlayer-js/chains";
import type { GenLayerChain } from "genlayer-js/types";

type Address = `0x${string}`;

/** One consensus deployment on a GenLayer rollup. */
export interface Deployment {
  /** Shown to wallets and in logs. */
  name: string;
  chainId: number;
  /** Block 0 hash of the rollup. A different value means the RPC points at another chain. */
  genesisHash: `0x${string}`;
  /** Block the deployment starts at (its AddressManager). */
  genesisBlock: number;
  /** GenLayer node RPC: serves gen_* AND passes eth_* through. */
  genlayerRpc: string;
  /**
   * Where eth_* calls (signed transactions and reads alike) go instead of `genlayerRpc`, which
   * then serves only gen_*. Unset = `genlayerRpc` takes everything.
   */
  ethRpc?: string;
  /** Plain EVM chain RPC (no gen_*). Rate-limited without a Conduit key. Use for the pool contract. */
  chainRpc: string;
  /** Plain EVM explorer of the chain (blocks, EVM transactions, the pool). */
  chainExplorer: string;
  /** GenLayer explorer of this deployment: its transactions (`/tx/<hash>`) and contracts (`/address/<a>`). */
  genlayerExplorer: string;
  /**
   * First epoch (Staking.epoch()) in which this deployment accepts GenLayer transactions
   * (intelligent-contract deploys, writes, appeals). Before it, only the EVM layer is usable:
   * plain chain transactions and reads. Unset = open since genesis. Checked live, never assumed:
   * lib/genlayer/readiness.ts.
   */
  overlayFromEpoch?: number;
  contracts: {
    addressManager: Address;
    consensusMain: Address;
    consensusData: Address;
    staking: Address;
    stakingData: Address;
    feeManager: Address;
    roundsStorage: Address;
    appeals: Address;
    validatorWalletFactory: Address;
  };
}

/** Bradbury Phase 3 (consensus v0.6.0, deployed 2026-11-24 on chain 4221). */
const BRADBURY_PHASE_3: Deployment = {
  name: "GenLayer Bradbury Phase 3",
  chainId: 4221,
  genesisHash: "0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4",
  genesisBlock: 694191,
  genlayerRpc: process.env.NEXT_PUBLIC_BRADBURY_GENLAYER_RPC?.trim() || "https://rpc.bradbury.genlayer.com",
  ethRpc: "https://rpc.testnet-chain.genlayer.com",
  chainRpc: "https://rpc.testnet-chain.genlayer.com",
  chainExplorer: "https://scan.testnet-chain.genlayer.com",
  genlayerExplorer: "https://scan.bradbury.genlayer.com",
  contracts: {
    addressManager: "0x0192C6C9482251790965B7136352B26234d81d79",
    consensusMain: "0x0f4F0e05475723790E4a2ed0598370783C300926",
    consensusData: "0x2247b85b7ca7fb1Fea990b4aFAB4328D9c597f28",
    staking: "0xcE16862EAf10B97A0619BeBb662991fb4a52e346",
    stakingData: "0x93C23BB63772868D536e7f4A46f8D947E0b9538C",
    feeManager: "0x8E8B6194020dB1CbEf9C6c9dcFeE8FfF1e5E33c3",
    roundsStorage: "0xa6bdB728B82c23786D6e3CAfc0B97235490A64Fb",
    appeals: "0x10F2d70ABB8F588f96bEB1a02c99163EB75A2CF1",
    validatorWalletFactory: "0xfE7bA48e90FeA19C955c18bBDE8BdC0810C2e6ed",
  },
};

/** The Bradbury deployment this app talks to. */
export const BRADBURY: Deployment = BRADBURY_PHASE_3;

/**
 * Clarke (consensus v0.6.1, deployed 2026-11-26 on chain 4221), live ALONGSIDE Phase 3: same
 * chain, chain RPC, explorer and GEN balances; told apart only by contract address.
 *
 * Sources: genlayerlabs/genlayer-networks clarke/testnet_deployments.json (key
 * genlayerOrbitTestnet.deployment_clarke). Every address below was read back from the Clarke
 * AddressManager on the live chain on 2026-12-07 (getAddress(name)), and each has code.
 *
 * Node RPC https://rpc.clarke.genlayer.com (published 2026-12-07; load balancer
 * "stakegen-clarke-phase-1"). Checked 2026-12-07: chain 4221 with Bradbury's genesis hash,
 * gen_syncing answers (1 block behind), gen_getTransactionLifecycle reads Clarke's
 * ConsensusData (a Phase 3 tx is "Uninitialized" there), eth_* reads pass through (2-12 s),
 * eth_sendRawTransaction is "method not found" (sends go to the chain RPC, as on Phase 3).
 * A gen_call deploy simulation (contracts/load-check.mjs) fails "failed to get fee inputs" on
 * Clarke AND on the Phase 3 node alike (2026-12-07), so that is the check, not Clarke's epoch.
 * NEXT_PUBLIC_CLARKE_GENLAYER_RPC overrides the node.
 *
 * Explorer https://scan.clarke.genlayer.com (live 2026-12-11).
 *
 * Epoch 0 started 2026-11-26 13:05:24 UTC; GenLayer transactions open at epoch 1
 * (`overlayFromEpoch`). Checked 2026-12-11: epoch 2, overlay open, node 0 blocks behind. Uptime has
 * the Clarke Heartbeat (a system job) and anyone's jobs, paid from the same UptimePool as Bradbury's
 * (the pool lives on chain 4221's EVM layer, which both deployments share).
 */
export const CLARKE: Deployment = {
  name: "GenLayer Clarke",
  chainId: 4221,
  genesisHash: "0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4",
  genesisBlock: 713692,
  genlayerRpc: process.env.NEXT_PUBLIC_CLARKE_GENLAYER_RPC?.trim() || "https://rpc.clarke.genlayer.com",
  ethRpc: "https://rpc.testnet-chain.genlayer.com",
  chainRpc: "https://rpc.testnet-chain.genlayer.com",
  chainExplorer: "https://scan.testnet-chain.genlayer.com",
  genlayerExplorer: "https://scan.clarke.genlayer.com",
  overlayFromEpoch: 1,
  contracts: {
    addressManager: "0xA79dA7c238905fD0F10298cD579B0733ad1B1d0E",
    consensusMain: "0xa44222E0beDaB12329557499ae6E555b1c9D02ee",
    consensusData: "0x16Ef1E1EF400A7fE0e572445974b95DA17370de9",
    staking: "0x711d111510Af2Bb35c3929b709677a1E9f8ffce2",
    stakingData: "0x71363633A2E3a1F992999703A91190d623863859",
    feeManager: "0xd072dce2439d46C1F972810C6593D744c919b48a",
    roundsStorage: "0xefD3b249591a0fBe1cdf6d3b4e36e7D8Dee7d4C4",
    appeals: "0xd6a836eb592Dd0b216f65bDc954Ca5bCff5DDaa2",
    validatorWalletFactory: "0xB169708a4a1C14503906C4eCfA07A61E5968209E",
  },
};

function withAddress<T extends { address: Address } | null>(c: T, address: Address): T {
  if (c === null) throw new Error("genlayer-js chain is missing a contract this override expects");
  return { ...c, address };
}

/** The genlayer-js chain for a deployment: the SDK's ABIs with this deployment's addresses. */
function chainFor(d: Deployment): GenLayerChain {
  return {
    ...testnetBradbury,
    id: d.chainId,
    name: d.name,
    rpcUrls: { default: { http: [d.genlayerRpc] } },
    blockExplorers: { default: { name: "GenLayer Chain Explorer", url: d.chainExplorer } },
    consensusMainContract: withAddress(testnetBradbury.consensusMainContract, d.contracts.consensusMain),
    consensusDataContract: withAddress(testnetBradbury.consensusDataContract, d.contracts.consensusData),
    stakingContract: withAddress(testnetBradbury.stakingContract, d.contracts.staking),
    feeManagerContract: withAddress(testnetBradbury.feeManagerContract, d.contracts.feeManager),
    roundsStorageContract: withAddress(testnetBradbury.roundsStorageContract, d.contracts.roundsStorage),
    appealsContract: withAddress(testnetBradbury.appealsContract, d.contracts.appeals),
  };
}

export const bradburyChain: GenLayerChain = chainFor(BRADBURY);

/**
 * Clarke through the pinned genlayer-js 2.0.0-rc.2 ABIs. Checked 2026-12-11 against
 * genlayer-networks clarke/abi: every ConsensusMain, ConsensusData and FeeManager item the SDK
 * calls matches (the only differences, as on Phase 3, are two validator-only functions), and a
 * canary deploy was accepted on Clarke in 25 s.
 */
export const clarkeChain: GenLayerChain = chainFor(CLARKE);

export type NetworkKey = "studio" | "bradbury" | "clarke";

export interface NetworkConfig {
  key: NetworkKey;
  label: string;
  chain: GenLayerChain;
  /** Where the uptime pool lives; null where there is no pool (Studio GEN is free). */
  poolRpc: string | null;
  explorerUrl: string;
}

export const CHAINS: Record<NetworkKey, NetworkConfig> = {
  studio: {
    key: "studio",
    label: "GenLayer Studio",
    chain: studionet, // chain 61999, https://studio.genlayer.com/api
    poolRpc: null,
    explorerUrl: "https://explorer-studio.genlayer.com",
  },
  bradbury: {
    key: "bradbury",
    label: "Bradbury",
    chain: bradburyChain,
    poolRpc: BRADBURY.chainRpc,
    explorerUrl: BRADBURY.chainExplorer,
  },
  // Same chain as Bradbury, so the same pool. Its tx links go to Clarke's own explorer.
  clarke: {
    key: "clarke",
    label: "Clarke",
    chain: clarkeChain,
    poolRpc: CLARKE.chainRpc,
    explorerUrl: CLARKE.genlayerExplorer,
  },
};

/** Local Studio, for development only. */
export const LOCALNET = localnet;

/**
 * The testnets on chain 4221: every job there is signed by the scheduler wallet and paid from the
 * owner's UptimePool. Studio is the only network without a pool.
 */
export type PaidNetwork = "bradbury" | "clarke";
export const PAID_NETWORKS: readonly PaidNetwork[] = ["bradbury", "clarke"];
export function isPaid(n: string): n is PaidNetwork {
  return n === "bradbury" || n === "clarke";
}
export const DEPLOYMENTS: Record<PaidNetwork, Deployment> = { bradbury: BRADBURY, clarke: CLARKE };

/**
 * Uptime pool contract address per network, from env. Bradbury and Clarke share it: one contract
 * on chain 4221, one pool per job (its id is the job's), whichever deployment the job runs on.
 */
export function poolAddress(network: NetworkKey): Address | undefined {
  if (!isPaid(network)) return undefined;
  // Server-side, UPTIME_POOL_V2_BRADBURY (v2) wins; the browser learns it from /api/presets.
  const v = process.env.UPTIME_POOL_V2_BRADBURY || process.env.UPTIME_POOL_BRADBURY || process.env.NEXT_PUBLIC_UPTIME_POOL_BRADBURY;
  return v && v !== "undefined" ? (v.trim() as Address) : undefined;
}
