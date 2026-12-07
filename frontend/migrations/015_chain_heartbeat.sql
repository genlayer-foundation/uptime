-- GenLayer Testnet Chain heartbeat (src/lib/chainbeat): the plain-EVM L2 under Bradbury and Clarke
-- (chain 4221). One row per 5-minute slot; the row is claimed before anything is sent, so a slot
-- runs at most once. Idempotent, Postgres 14+.
CREATE TABLE IF NOT EXISTS chain_heartbeat_runs (
  slot        BIGINT PRIMARY KEY,   -- floor(unix seconds / 300)
  started_at  BIGINT NOT NULL,      -- unix seconds
  ok          BOOLEAN,              -- NULL while the run is in flight
  record      JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS chain_heartbeat_runs_started_idx ON chain_heartbeat_runs (started_at);
