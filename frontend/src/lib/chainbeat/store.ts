// Postgres store for the chain heartbeat (migrations/015_chain_heartbeat.sql), on the app's pool.
import { getPool } from "@/lib/jobs/db";
import type { ChainBeatRecord, ChainBeatStore } from "./runner";

export const MIGRATION_015 = "015_chain_heartbeat.sql";
/** migrations/015_chain_heartbeat.sql, verbatim (test/chainbeat.test.ts checks it). */
export const MIGRATION_015_SQL = `CREATE TABLE IF NOT EXISTS chain_heartbeat_runs (
  slot        BIGINT PRIMARY KEY,
  started_at  BIGINT NOT NULL,
  ok          BOOLEAN,
  record      JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS chain_heartbeat_runs_started_idx ON chain_heartbeat_runs (started_at);`;

/**
 * Applies migration 015 from inside the app when its table is missing (the production DATABASE_URL
 * is only readable by the deployment). Idempotent, and recorded in schema_migrations exactly as
 * scripts/migrate.mjs does, so a later `npm run db:migrate` skips it.
 */
export async function ensureChainBeatTable(): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query(MIGRATION_015_SQL);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
    );
    await client.query("INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING", [MIGRATION_015]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export const pgChainBeatStore: ChainBeatStore = {
  async claim(slot, startedAt) {
    const { rowCount } = await getPool().query(
      `INSERT INTO chain_heartbeat_runs (slot, started_at, ok, record) VALUES ($1, $2, NULL, '{}'::jsonb)
       ON CONFLICT (slot) DO NOTHING`,
      [slot, startedAt]
    );
    return rowCount === 1;
  },
  async save(rec) {
    await getPool().query(`UPDATE chain_heartbeat_runs SET ok = $2, record = $3::jsonb WHERE slot = $1`, [
      rec.slot,
      rec.ok,
      JSON.stringify(rec),
    ]);
  },
  async previous(slot) {
    const { rows } = await getPool().query(
      `SELECT record FROM chain_heartbeat_runs WHERE slot < $1 AND ok IS NOT NULL ORDER BY slot DESC LIMIT 1`,
      [slot]
    );
    return (rows[0]?.record as ChainBeatRecord) ?? null;
  },
};

/** Finished runs since `sinceSec`, oldest first. */
export async function getChainBeats(sinceSec: number): Promise<ChainBeatRecord[]> {
  const { rows } = await getPool().query(
    `SELECT record FROM chain_heartbeat_runs WHERE started_at >= $1 AND ok IS NOT NULL ORDER BY slot`,
    [sinceSec]
  );
  return rows.map((r) => r.record as ChainBeatRecord);
}
