// The one place that decides which private key signs GenLayer txs for a
// network. Used by the job executor (lib/jobs/chain.ts) and the Heartbeat
// runner (lib/genlayer/client.ts), so both sign as the same scheduler wallet.
//
//   studio    RELAYER_KEY_STUDIO
//   bradbury  RELAYER_KEY_BRADBURY
//   clarke    RELAYER_KEY_CLARKE, else RELAYER_KEY_BRADBURY (same chain 4221, one EOA serves both
//             deployments; dispatch sends sequentially, so they share the nonce safely)
//
// Never logs or returns anything but the key itself to its caller.

export type SignerNetwork = "studio" | "bradbury" | "clarke";

type Env = Record<string, string | undefined>;

function clean(v: string | undefined): string | null {
  const k = v?.trim();
  return k ? k : null;
}

export function signingKey(n: SignerNetwork, env: Env = process.env): `0x${string}` | null {
  if (n === "studio") return clean(env.RELAYER_KEY_STUDIO) as `0x${string}` | null;
  if (n === "clarke") return (clean(env.RELAYER_KEY_CLARKE) ?? clean(env.RELAYER_KEY_BRADBURY)) as `0x${string}` | null;
  return clean(env.RELAYER_KEY_BRADBURY) as `0x${string}` | null;
}
