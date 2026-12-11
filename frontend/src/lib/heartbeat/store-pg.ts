// Postgres backend for the Heartbeat (migrations/011_heartbeat.sql + 013_heartbeat_write.sql +
// 016_heartbeat_network.sql), on the app's one pool (lib/jobs/db.ts). Records come back exactly
// as they went in, results in the order they were resolved (oldest first), pending in submission
// order. Every call is for ONE network (lib/heartbeat/networks.ts): Bradbury's rows keep their
// historical ids, other networks' row ids are prefixed "<network>:" (the record inside is
// unchanged), and each network counts its own ticks.
import { getPool } from "@/lib/jobs/db";
import type { HeartbeatNet } from "./networks";
import type { ProbeRecord } from "./types";

let ready = false;
let networked = false;

// Test hook: forget the per-instance caches.
export function resetPgStoreCache(): void {
  ready = false;
  networked = false;
}

export const MIGRATION_016 = "016_heartbeat_network.sql";
/** migrations/016_heartbeat_network.sql, verbatim (test/heartbeat.store.test.ts checks it). */
export const MIGRATION_016_SQL = `ALTER TABLE heartbeat_probes ADD COLUMN IF NOT EXISTS network text NOT NULL DEFAULT 'bradbury';
CREATE INDEX IF NOT EXISTS heartbeat_probes_net_pending_idx
  ON heartbeat_probes (network, submitted_at) WHERE resolved_seq IS NULL;
CREATE INDEX IF NOT EXISTS heartbeat_probes_net_resolved_idx
  ON heartbeat_probes (network, resolved_seq) WHERE resolved_seq IS NOT NULL;
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_network_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_network_check CHECK (network IN ('studio', 'bradbury', 'clarke'));
ALTER TABLE alert_emails DROP CONSTRAINT IF EXISTS alert_emails_network_check;
ALTER TABLE alert_emails ADD CONSTRAINT alert_emails_network_check CHECK (network IN ('studio', 'bradbury', 'clarke'));`;

/**
 * Applies migration 016 from inside the app when the column is missing: the production
 * DATABASE_URL is readable only by the deployment. Idempotent, serialized by an advisory lock
 * (two instances may race here), and recorded in schema_migrations exactly as
 * scripts/migrate.mjs does, so a later `npm run db:migrate` skips it.
 */
async function ensureNetworkColumn(): Promise<void> {
  if (networked) return;
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(16016)");
    await client.query(MIGRATION_016_SQL);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
    );
    await client.query("INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING", [MIGRATION_016]);
    await client.query("COMMIT");
    networked = true;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// True once migrations 011 and 013 are applied (013 lets kind = 'write' in); 016 is then applied
// here if missing. False before 011/013 (the caller falls back to KV). Only a true answer is
// cached, so the switch happens on the first call after `npm run db:migrate`, without a redeploy.
export async function pgReady(): Promise<boolean> {
  if (ready) return true;
  const { rows } = await getPool().query(
    `SELECT to_regclass('heartbeat_probes') IS NOT NULL AND to_regclass('heartbeat_state') IS NOT NULL
        AND COALESCE((SELECT pg_get_constraintdef(c.oid) LIKE '%write%' FROM pg_constraint c
                      WHERE c.conname = 'heartbeat_probes_kind_check'
                        AND c.conrelid = to_regclass('heartbeat_probes')), true) AS ok,
            EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'heartbeat_probes' AND column_name = 'network'
                      AND table_schema = ANY (current_schemas(false))) AS networked`
  );
  if (!rows[0].ok) return false;
  if (rows[0].networked) networked = true;
  else await ensureNetworkColumn();
  ready = true;
  return true;
}

const rowId = (net: HeartbeatNet, id: string) => (net === "bradbury" ? id : `${net}:${id}`);
const tickName = (net: HeartbeatNet) => (net === "bradbury" ? "tick" : `tick:${net}`);

export async function nextTick(net: HeartbeatNet = "bradbury"): Promise<number> {
  const { rows } = await getPool().query(
    `INSERT INTO heartbeat_state (name, value) VALUES ($1, 1)
     ON CONFLICT (name) DO UPDATE SET value = heartbeat_state.value + 1, updated_at = now()
     RETURNING value`,
    [tickName(net)]
  );
  return Number(rows[0].value);
}

const UPSERT = `INSERT INTO heartbeat_probes (id, tick, kind, submitted_at, resolved_seq, record, network)
  VALUES ($1, $2, $3, $4, %SEQ%, $5::json, $6)
  ON CONFLICT (id) DO UPDATE SET tick = EXCLUDED.tick, kind = EXCLUDED.kind,
    submitted_at = EXCLUDED.submitted_at, resolved_seq = EXCLUDED.resolved_seq, record = EXCLUDED.record`;

const params = (net: HeartbeatNet, r: ProbeRecord) => [rowId(net, r.id), r.tick, r.kind, r.submittedAt, JSON.stringify(r), net];

export async function addPending(rec: ProbeRecord, net: HeartbeatNet = "bradbury"): Promise<void> {
  await getPool().query(UPSERT.replace("%SEQ%", "NULL"), params(net, rec));
}

// Insert a pending record only if its id is free. One statement, so of two
// callers racing for the same id exactly one gets true.
export async function claim(rec: ProbeRecord, net: HeartbeatNet = "bradbury"): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `INSERT INTO heartbeat_probes (id, tick, kind, submitted_at, resolved_seq, record, network)
     VALUES ($1, $2, $3, $4, NULL, $5::json, $6) ON CONFLICT (id) DO NOTHING`,
    params(net, rec)
  );
  return rowCount === 1;
}

export async function getPending(net: HeartbeatNet = "bradbury"): Promise<ProbeRecord[]> {
  const { rows } = await getPool().query(
    "SELECT record FROM heartbeat_probes WHERE network = $1 AND resolved_seq IS NULL ORDER BY submitted_at, id",
    [net]
  );
  return rows.map((r) => r.record as ProbeRecord);
}

export async function resolve(rec: ProbeRecord, net: HeartbeatNet = "bradbury"): Promise<void> {
  await getPool().query(UPSERT.replace("%SEQ%", "nextval('heartbeat_resolved_seq')"), params(net, rec));
}

export async function getResults(sinceSec: number, net: HeartbeatNet = "bradbury"): Promise<ProbeRecord[]> {
  const { rows } = await getPool().query(
    `SELECT record FROM heartbeat_probes
     WHERE network = $1 AND resolved_seq IS NOT NULL AND submitted_at >= $2 ORDER BY resolved_seq`,
    [net, sinceSec]
  );
  return rows.map((r) => r.record as ProbeRecord);
}
