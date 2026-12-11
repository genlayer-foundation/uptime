import { createClient, createAccount } from "genlayer-js";
import { BRADBURY, CLARKE, bradburyChain, clarkeChain, type Deployment } from "../chains";
import { CLARKE_HEARTBEAT_CONTRACT, HEARTBEAT_LABEL, type HeartbeatNet } from "../heartbeat/networks";
import { signingKey } from "../signer";
import { withFees } from "./fees";
import { routeDeployment } from "./rpcRoute";

// The Heartbeat example job runs on Bradbury and on Clarke (lib/heartbeat/networks.ts), each
// through the explicit chain config (lib/chains.ts): the pinned genlayer-js's own
// testnetBradbury carries an older deployment's consensus addresses.
const DEPLOYMENTS: Record<HeartbeatNet, { deployment: Deployment; chain: typeof bradburyChain }> = {
  bradbury: { deployment: BRADBURY, chain: bradburyChain },
  clarke: { deployment: CLARKE, chain: clarkeChain },
};

export function heartbeatNetwork(net: HeartbeatNet) {
  const d = DEPLOYMENTS[net];
  return { name: HEARTBEAT_LABEL[net], chain: d.chain, deployment: d.deployment, explorerUrl: d.deployment.genlayerExplorer };
}

/** Bradbury's, as before. */
export const NETWORK = heartbeatNetwork("bradbury");

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function getContractAddress(net: HeartbeatNet = "bradbury"): `0x${string}` | undefined {
  const val =
    net === "bradbury"
      ? process.env.HEARTBEAT_CONTRACT || process.env.NEXT_PUBLIC_HEARTBEAT_CONTRACT
      : process.env.HEARTBEAT_CONTRACT_CLARKE?.trim() || CLARKE_HEARTBEAT_CONTRACT;
  if (!val || val === "undefined") return undefined;
  const v = val.trim();
  return net === "bradbury" || ADDRESS.test(v) ? (v as `0x${string}`) : undefined;
}

export function getReadClient(net: HeartbeatNet = "bradbury") {
  const n = heartbeatNetwork(net);
  // gen_* on the node RPC, eth_* (ConsensusData reads) on the chain RPC (rpcRoute.ts).
  routeDeployment(n.deployment);
  return createClient({ chain: n.chain });
}

export function getWriteClient(net: HeartbeatNet = "bradbury") {
  const n = heartbeatNetwork(net);
  // Same signer as that network's job executor: the scheduler wallet (RELAYER_KEY_BRADBURY;
  // Clarke: RELAYER_KEY_CLARKE, else the same key), which must be the Heartbeat contract's operator.
  const privateKey = signingKey(net);
  if (!privateKey) throw new Error(net === "bradbury" ? "RELAYER_KEY_BRADBURY not configured" : "RELAYER_KEY_CLARKE / RELAYER_KEY_BRADBURY not configured");
  const account = createAccount(privateKey);
  // Signed txs, fee quotes and gas estimates go to the chain RPC; gen_* stays on the node (rpcRoute.ts).
  routeDeployment(n.deployment);
  // Every deploy/write carries the fee deposit (lib/genlayer/fees.ts).
  return withFees(createClient({ chain: n.chain, account }), net);
}

export function txExplorerLink(txHash: string, net: HeartbeatNet = "bradbury"): string {
  return `${heartbeatNetwork(net).explorerUrl}/tx/${txHash}`;
}
