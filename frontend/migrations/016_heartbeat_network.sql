-- Heartbeat on more than one network: Bradbury and Clarke (lib/heartbeat/networks.ts).
-- Every existing record is Bradbury's. Clarke's rows carry ids prefixed "clarke:" (a tick
-- number repeats across networks); its tick counter is heartbeat_state 'tick:clarke'.
-- Also lets jobs (and their alert emails) be on network 'clarke' (the Clarke Heartbeat job).
-- Idempotent, Postgres 14+. lib/heartbeat/store-pg.ts applies this same SQL itself when the
-- column is missing (the production DATABASE_URL is readable only by the deployment).
ALTER TABLE heartbeat_probes ADD COLUMN IF NOT EXISTS network text NOT NULL DEFAULT 'bradbury';
CREATE INDEX IF NOT EXISTS heartbeat_probes_net_pending_idx
  ON heartbeat_probes (network, submitted_at) WHERE resolved_seq IS NULL;
CREATE INDEX IF NOT EXISTS heartbeat_probes_net_resolved_idx
  ON heartbeat_probes (network, resolved_seq) WHERE resolved_seq IS NOT NULL;
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_network_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_network_check CHECK (network IN ('studio', 'bradbury', 'clarke'));
ALTER TABLE alert_emails DROP CONSTRAINT IF EXISTS alert_emails_network_check;
ALTER TABLE alert_emails ADD CONSTRAINT alert_emails_network_check CHECK (network IN ('studio', 'bradbury', 'clarke'));
