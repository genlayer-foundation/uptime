// Postgres store for the chain heartbeat (migrations/015_chain_heartbeat.sql), on the app's pool.
import { getPool } from "@/lib/jobs/db";
import type { ChainBeatRecord, ChainBeatStore } from "./runner";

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
