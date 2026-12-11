// The networks the Heartbeat runs on: Bradbury (Phase 3) and Clarke, two consensus deployments
// on the same chain 4221. Each has its own heartbeat.py deployment (an intelligent contract lives
// in ONE deployment), its own tick counter and records (heartbeat_probes.network, migration 016),
// its own public system job and its own dashboard. Client-safe: no env reads except the
// optional contract override, which only the server sees.

export type HeartbeatNet = "bradbury" | "clarke";

export const HEARTBEAT_NETS: readonly HeartbeatNet[] = ["bradbury", "clarke"];

export function isHeartbeatNet(v: unknown): v is HeartbeatNet {
  return v === "bradbury" || v === "clarke";
}

/** Shown in the dashboard and as the job's name ("Clarke Heartbeat"). */
export const HEARTBEAT_LABEL: Record<HeartbeatNet, string> = { bradbury: "Bradbury", clarke: "Clarke" };

export const HEARTBEAT_PAGE: Record<HeartbeatNet, string> = {
  bradbury: "/examples/bradbury-heartbeat",
  clarke: "/examples/clarke-heartbeat",
};

/**
 * Clarke's heartbeat.py (contracts/build/bradbury/heartbeat.py: Clarke runs Bradbury's GenVM),
 * deployed 2026-12-11 by the Claude dev wallet 0xaDFb…b4b2 (its owner), tx 0xd9f809c3…a163,
 * operator = the Bradbury scheduler wallet 0xDcA4…84dd (RELAYER_KEY_BRADBURY, which signs Clarke
 * too unless RELAYER_KEY_CLARKE is set). HEARTBEAT_CONTRACT_CLARKE overrides it.
 */
export const CLARKE_HEARTBEAT_CONTRACT = "0x6F6b247901328Ef77F0c434FeB517da6a01c5A2B";

/**
 * Seconds past the hour a network's tick is due. Bradbury ticks at the top of the hour; Clarke at
 * half past, so the two never queue behind each other in one dispatch, nor share a nonce burst.
 */
export const HEARTBEAT_OFFSET_SEC: Record<HeartbeatNet, number> = { bradbury: 0, clarke: 1800 };
