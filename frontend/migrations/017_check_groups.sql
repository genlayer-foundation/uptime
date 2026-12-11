-- Check groups (lib/jobs/scoring.ts): a job's steps scored in named sets with a target %, and
-- each step run's scored outcome, so the calendar can colour every group per day in SQL.
--   jobs.check_groups        CheckGroup[] (NULL = the default group "All checks")
--   step_runs.outcome        ok | fail | ours | pending, set when the step is decided
--   step_runs.first_outcome  the first try's outcome, when the step was appealed on failure
--   step_runs.appeal         {at, rounds, status, error?, bondWei?}: the appeal on failure
-- Rows decided before this migration have no outcome: the reader derives one from the status.
-- The Heartbeat job recorded its two rotating probes as step "probe" (the probe id in
-- result.qid); each probe id is now its own step, so its group can be told apart.
-- Idempotent, Postgres 14+. lib/jobs/repo.ts applies this same SQL itself when the column is
-- missing (the production DATABASE_URL is readable only by the deployment).
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS check_groups jsonb;
ALTER TABLE step_runs ADD COLUMN IF NOT EXISTS outcome text;
ALTER TABLE step_runs ADD COLUMN IF NOT EXISTS first_outcome text;
ALTER TABLE step_runs ADD COLUMN IF NOT EXISTS appeal jsonb;
ALTER TABLE step_runs DROP CONSTRAINT IF EXISTS step_runs_outcome_check;
ALTER TABLE step_runs ADD CONSTRAINT step_runs_outcome_check CHECK (outcome IN ('ok', 'fail', 'ours', 'pending'));
ALTER TABLE step_runs DROP CONSTRAINT IF EXISTS step_runs_first_outcome_check;
ALTER TABLE step_runs ADD CONSTRAINT step_runs_first_outcome_check CHECK (first_outcome IN ('ok', 'fail', 'ours', 'pending'));
UPDATE step_runs sr SET step_id = sr.result->>'qid'
  FROM runs r JOIN jobs j ON j.id = r.job_id
 WHERE sr.run_id = r.id AND j.system AND j.preset = 'heartbeat' AND sr.step_id = 'probe' AND sr.result ? 'qid';
