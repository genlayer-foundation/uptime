// Data layer. `Repo` is the seam: Postgres in production (PgRepo, below),
// an in-memory twin in tests (test/memoryRepo.ts). Times are unix seconds at
// this boundary; the SQL stores timestamptz.

import type { Pool, PoolClient } from "pg";
import type { DayCount } from "./calendar";
import type { CheckCount } from "./scoring";
import { getPool } from "./db";
import type { JobRow, JobState, NewJob, RunRow, RunState, StepRunRow } from "./internal";
import type { ScheduleRow } from "./schedule";
import type { Assertion, CheckGroup, Network, Schedule, Step } from "./types";

export interface JobPatch {
  name?: string;
  schedule?: Schedule;
  steps?: Step[];
  assertions?: Assertion[];
  checkGroups?: CheckGroup[] | null;
  public?: boolean;
  state?: JobState;
  stateReason?: string | null;
  perRunCapWei?: string | null;
}

export interface NewRunRow {
  id: string;
  jobId: string;
  group: string;
  scheduledFor: number;
  state: RunState;
  cursor?: number;
  pass?: boolean | null;
  error?: string | null;
  meta?: Record<string, unknown>;
}

export interface RunPatch {
  state?: RunState;
  cursor?: number;
  pass?: boolean | null;
  error?: string | null;
  meta?: Record<string, unknown>; // replaces the whole object
}

export interface DueItem {
  job: JobRow;
  schedule: ScheduleRow;
}

export interface ChargeLine {
  runId: string;
  idx: number;
  jobId: string;
  poolId: string;
  // From `unsettled`: the step's recorded gas. `settle` replaces it with the
  // amount actually charged (pricing.runChargeWei on the fee line).
  amountWei: string;
  // The run's first transaction step: it also carries the run's flat fee.
  runFee?: boolean;
  // The job's off-chain per-run cap (jobs.per_run_cap_wei), if any.
  capWei?: string | null;
}

export interface LineOutcome {
  charged: boolean;
  reason?: string;
}

export const MAX_CHARGE_ATTEMPTS = 3;

export interface Repo {
  upsertUser(wallet: string): Promise<void>;
  createNonce(nonce: string): Promise<void>;
  consumeNonce(nonce: string, maxAgeSec: number): Promise<boolean>;

  createJob(j: NewJob): Promise<JobRow>;
  getJob(id: string): Promise<JobRow | null>;
  listJobs(owner: string): Promise<JobRow[]>;
  listPublicJobs(): Promise<JobRow[]>;
  listAllJobs(limit: number): Promise<JobRow[]>; // operators only
  countLiveJobs(owner: string, network: Network): Promise<number>;
  findSystemJob(network: Network, preset: string): Promise<JobRow | null>;
  updateJob(id: string, patch: JobPatch): Promise<JobRow | null>;
  replaceSchedules(id: string, schedules: ScheduleRow[]): Promise<void>;

  dueSchedules(nowSec: number, limit: number): Promise<DueItem[]>;
  // Optimistic claim: succeeds only if nextDueAt is still `expectedNext`, so two
  // overlapping dispatchers can never both take one slot.
  claimSlot(jobId: string, group: string, expectedNext: number, slot: number, next: number): Promise<boolean>;

  // null when (job, group, scheduledFor) already exists.
  createRun(r: NewRunRow): Promise<RunRow | null>;
  updateRun(id: string, p: RunPatch): Promise<void>;
  saveStepRun(runId: string, s: StepRunRow): Promise<void>;
  // Appeal on failure: true for the one caller that may file it (sets a placeholder `appeal`).
  claimAppeal(runId: string, idx: number, atSec: number): Promise<boolean>;
  /** True when an active job (other than the Heartbeat, which appeals on its own) appeals on failure. */
  appealJobsActive(): Promise<boolean>;
  getRun(id: string): Promise<RunRow | null>;
  // "Run now" (lib/jobs/manual.ts). Atomic per job: refuses while another manual
  // run is RUNNING (and younger than `staleSec`) or one started < gapSec ago.
  createManualRun(r: NewRunRow, nowSec: number, gapSec: number, staleSec: number): Promise<RunRow | null>;
  manualRunBlocked(jobId: string, nowSec: number, gapSec: number, staleSec: number): Promise<boolean>;
  txHashUsed(hash: string): Promise<boolean>;
  runningRuns(limit: number): Promise<RunRow[]>;
  listRuns(jobId: string, limit: number): Promise<RunRow[]>;
  lastDeployAddress(jobId: string, stepId: string): Promise<string | null>;
  // Finished runs in a row (newest first) with pass === false.
  consecutiveFailures(jobId: string): Promise<number>;
  /** Scheduled runs per UTC day since `sinceSec` (manual runs excluded), oldest first. */
  dailyRuns(jobId: string, sinceSec: number): Promise<DayCount[]>;
  /** Scheduled runs' checks per UTC day, step and outcome since `sinceSec` (scoring.ts), oldest first. */
  dailyChecks(jobId: string, sinceSec: number): Promise<CheckCount[]>;

  // Decided Bradbury step runs not yet charged: every one with gas, plus (when
  // `feeLines`) each run's first transaction step even without gas, flagged
  // `runFee`, so the run's flat fee is charged exactly once. Only FINISHED runs
  // (not RUNNING), with a run's lines adjacent and in step order: `settle`
  // charges a whole run as ONE line, so the per-run cap covers every step.
  unsettled(network: Network, untilSec: number, maxLines: number, opts?: { feeLines?: boolean }): Promise<ChargeLine[]>;
  // Records the batch and returns its local id and the on-chain settlementId
  // (>= minOnchainId, strictly above every earlier one).
  recordSettlement(network: Network, untilSec: number, lines: ChargeLine[], minOnchainId: bigint): Promise<{ id: number; onchainId: bigint }>;
  finishSettlement(
    id: number,
    r: { ok: boolean; txHash: string | null; error: string | null; outcomes?: LineOutcome[]; chargedWei?: string; keepLocked?: boolean }
  ): Promise<void>;
}

// ---------------------------------------------------------------------------

export const MIGRATION_017 = "017_check_groups.sql";
/** migrations/017_check_groups.sql without its comments (test/scoring.test.ts checks it). */
export const MIGRATION_017_SQL = `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS check_groups jsonb;
ALTER TABLE step_runs ADD COLUMN IF NOT EXISTS outcome text;
ALTER TABLE step_runs ADD COLUMN IF NOT EXISTS first_outcome text;
ALTER TABLE step_runs ADD COLUMN IF NOT EXISTS appeal jsonb;
ALTER TABLE step_runs DROP CONSTRAINT IF EXISTS step_runs_outcome_check;
ALTER TABLE step_runs ADD CONSTRAINT step_runs_outcome_check CHECK (outcome IN ('ok', 'fail', 'ours', 'pending'));
ALTER TABLE step_runs DROP CONSTRAINT IF EXISTS step_runs_first_outcome_check;
ALTER TABLE step_runs ADD CONSTRAINT step_runs_first_outcome_check CHECK (first_outcome IN ('ok', 'fail', 'ours', 'pending'));
UPDATE step_runs sr SET step_id = sr.result->>'qid'
  FROM runs r JOIN jobs j ON j.id = r.job_id
 WHERE sr.run_id = r.id AND j.system AND j.preset = 'heartbeat' AND sr.step_id = 'probe' AND sr.result ? 'qid';`;

let scored = false;

/** Test hook: forget that 017 was seen. */
export function resetScoringSchemaCache(): void {
  scored = false;
}

/**
 * Applies migration 017 from inside the app when its column is missing: the production
 * DATABASE_URL is readable only by the deployment. Idempotent, serialized by an advisory lock,
 * and recorded in schema_migrations exactly as scripts/migrate.mjs does.
 */
export async function ensureScoringSchema(pool: Pool): Promise<void> {
  if (scored) return;
  const { rows } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_name = 'step_runs' AND column_name = 'first_outcome'
                       AND table_schema = ANY (current_schemas(false))) AS ok`
  );
  if (rows[0].ok) {
    scored = true;
    return;
  }
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(16017)");
    await c.query(MIGRATION_017_SQL);
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    await c.query("INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING", [MIGRATION_017]);
    await c.query("COMMIT");
    scored = true;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// A step run's outcome when it was decided before 017 (no outcome stored): scoring.stepOutcome
// without assertions, from the status alone.
const TRANSIENT_SQL = String.raw`'timed? ?out|fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|socket|-32603|internal error|HTTP 5\d\d|HTTP 429|rate.?limit|network error|not read back'`;
const LEGACY_OUTCOME = `CASE
  WHEN sr.status = 'PENDING' THEN 'pending'
  WHEN sr.status = 'SUBMIT_FAILED' THEN 'ours'
  WHEN sr.status IN ('ACCEPTED', 'FINALIZED') THEN CASE WHEN sr.error IS NULL THEN 'ok' ELSE 'fail' END
  WHEN sr.status = 'TIMEOUT' AND sr.chain_status IS NULL AND sr.error IS NOT NULL
       AND sr.error !~* 'no decision|no receipt' AND sr.error ~* ${TRANSIENT_SQL} THEN 'ours'
  WHEN sr.status = 'ERROR' AND sr.tx_hash IS NULL AND sr.error ~* ${TRANSIENT_SQL} THEN 'ours'
  ELSE 'fail' END`;

const ts = (d: Date | null | undefined): number | null => (d ? Math.floor(d.getTime() / 1000) : null);
const at = (sec: number) => new Date(sec * 1000);
type Row = Record<string, unknown>;

function toSchedule(r: Row): ScheduleRow {
  return {
    action: r.grp as string,
    intervalSec: r.interval_sec == null ? null : Number(r.interval_sec),
    cron: (r.cron as string | null) ?? null,
    anchorAt: ts(r.anchor_at as Date)!,
    nextDueAt: ts(r.next_due_at as Date)!,
    lastSlotAt: ts(r.last_slot_at as Date | null),
  };
}

function toJobRow(r: Row, schedules: ScheduleRow[]): JobRow {
  return {
    id: String(r.id),
    owner: r.owner as string,
    name: r.name as string,
    network: r.network as Network,
    preset: (r.preset as string | null) ?? null,
    schedule: r.schedule as Schedule,
    steps: r.steps as Step[],
    assertions: (r.assertions as Assertion[]) ?? [],
    checkGroups: (r.check_groups as CheckGroup[] | null | undefined) ?? null,
    state: r.state as JobState,
    stateReason: (r.state_reason as string | null) ?? null,
    system: Boolean(r.system),
    public: Boolean(r.public),
    poolId: r.pool_id as string,
    perRunCapWei: r.per_run_cap_wei == null ? null : String(r.per_run_cap_wei),
    createdAt: ts(r.created_at as Date)!,
    updatedAt: ts(r.updated_at as Date)!,
    schedules,
  };
}

function toStepRun(r: Row): StepRunRow {
  const o: StepRunRow = {
    idx: Number(r.idx),
    stepId: r.step_id as string,
    kind: r.kind as StepRunRow["kind"],
    status: r.status as StepRunRow["status"],
    submittedAt: ts(r.submitted_at as Date | null),
    resolvedAt: ts(r.resolved_at as Date | null),
  };
  if (r.tx_hash) o.txHash = r.tx_hash as string;
  if (r.result !== null && r.result !== undefined) o.result = r.result;
  if (r.time_to_accepted_ms != null) o.timeToAcceptedMs = Number(r.time_to_accepted_ms);
  if (r.rounds != null) o.rounds = Number(r.rounds);
  if (r.votes) o.votes = r.votes as StepRunRow["votes"];
  if (r.gas_wei != null) o.gasWei = String(r.gas_wei);
  if (r.error) o.error = r.error as string;
  if (r.chain_status) o.chainStatus = r.chain_status as string;
  if (r.outcome) o.outcome = r.outcome as StepRunRow["outcome"];
  if (r.first_outcome) o.firstOutcome = r.first_outcome as StepRunRow["firstOutcome"];
  if (r.appeal) o.appeal = r.appeal as StepRunRow["appeal"];
  return o;
}

function toRun(r: Row, steps: StepRunRow[]): RunRow {
  return {
    id: String(r.id),
    jobId: String(r.job_id),
    group: r.grp as string,
    scheduledFor: ts(r.scheduled_for as Date)!,
    startedAt: ts(r.started_at as Date)!,
    state: r.state as RunState,
    cursor: Number(r.cursor),
    pass: (r.pass as boolean | null) ?? null,
    error: (r.error as string | null) ?? null,
    meta: (r.meta as Record<string, unknown>) ?? {},
    steps,
  };
}

const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));

async function insertSchedules(c: PoolClient, id: string, schedules: ScheduleRow[]) {
  for (const s of schedules) {
    await c.query(
      `INSERT INTO schedules (job_id, grp, interval_sec, cron, anchor_at, next_due_at, last_slot_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, s.action, s.intervalSec ?? null, s.cron ?? null, at(s.anchorAt), at(s.nextDueAt), s.lastSlotAt ? at(s.lastSlotAt) : null]
    );
  }
}

async function manualBlocked(c: PoolClient, jobId: string, nowSec: number, gapSec: number, staleSec: number) {
  const r = await c.query(
    `SELECT 1 FROM runs WHERE job_id = $1 AND grp = 'manual'
       AND ((state = 'RUNNING' AND scheduled_for > $2) OR scheduled_for > $3) LIMIT 1`,
    [jobId, at(nowSec - staleSec), at(nowSec - gapSec)]
  );
  return (r.rowCount ?? 0) > 0;
}

export class PgRepo implements Repo {
  constructor(private pool: Pool = getPool()) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }

  private async jobsWithSchedules(rows: Row[]): Promise<JobRow[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.id));
    const s = await this.pool.query("SELECT * FROM schedules WHERE job_id = ANY($1) ORDER BY grp", [ids]);
    return rows.map((r) => toJobRow(r, s.rows.filter((x) => x.job_id === r.id).map(toSchedule)));
  }

  private async runsWithSteps(rows: Row[]): Promise<RunRow[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.id));
    const s = await this.pool.query("SELECT * FROM step_runs WHERE run_id = ANY($1) ORDER BY run_id, idx", [ids]);
    return rows.map((r) => toRun(r, s.rows.filter((x) => x.run_id === r.id).map(toStepRun)));
  }

  async upsertUser(wallet: string) {
    await this.pool.query(
      `INSERT INTO users (wallet, last_login) VALUES ($1, now())
       ON CONFLICT (wallet) DO UPDATE SET last_login = now()`,
      [wallet.toLowerCase()]
    );
  }

  async createNonce(nonce: string) {
    await this.pool.query("INSERT INTO auth_nonces (nonce) VALUES ($1)", [nonce]);
    await this.pool.query("DELETE FROM auth_nonces WHERE created_at < now() - interval '1 day'");
  }

  async consumeNonce(nonce: string, maxAgeSec: number) {
    const r = await this.pool.query(
      `UPDATE auth_nonces SET used_at = now()
       WHERE nonce = $1 AND used_at IS NULL AND created_at > now() - make_interval(secs => $2)
       RETURNING nonce`,
      [nonce, maxAgeSec]
    );
    return (r.rowCount ?? 0) > 0;
  }

  async createJob(j: NewJob) {
    await ensureScoringSchema(this.pool);
    return this.tx(async (c) => {
      await c.query("INSERT INTO users (wallet) VALUES ($1) ON CONFLICT DO NOTHING", [j.owner]);
      const r = await c.query(
        `INSERT INTO jobs (owner, name, network, preset, schedule, steps, assertions, state, system, public, pool_id, per_run_cap_wei, id, check_groups)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [j.owner, j.name, j.network, j.preset, json(j.schedule), json(j.steps), json(j.assertions), j.state,
          j.system ?? false, j.public ?? false, j.poolId, j.perRunCapWei ?? null, j.id, j.checkGroups?.length ? json(j.checkGroups) : null]
      );
      await insertSchedules(c, j.id, j.schedules);
      return toJobRow(r.rows[0], j.schedules);
    });
  }

  async getJob(id: string) {
    const r = await this.pool.query("SELECT * FROM jobs WHERE id = $1 AND state <> 'deleted'", [id]);
    return (await this.jobsWithSchedules(r.rows))[0] ?? null;
  }

  async listJobs(owner: string) {
    const r = await this.pool.query(
      "SELECT * FROM jobs WHERE owner = $1 AND state <> 'deleted' ORDER BY created_at DESC",
      [owner.toLowerCase()]
    );
    return this.jobsWithSchedules(r.rows);
  }

  async listPublicJobs() {
    const r = await this.pool.query("SELECT * FROM jobs WHERE public AND state <> 'deleted' ORDER BY system DESC, created_at");
    return this.jobsWithSchedules(r.rows);
  }

  async listAllJobs(limit: number) {
    const r = await this.pool.query("SELECT * FROM jobs WHERE state <> 'deleted' ORDER BY created_at DESC LIMIT $1", [limit]);
    return this.jobsWithSchedules(r.rows);
  }

  async countLiveJobs(owner: string, network: Network) {
    const r = await this.pool.query(
      "SELECT count(*)::int AS n FROM jobs WHERE owner = $1 AND network = $2 AND state <> 'deleted' AND NOT system",
      [owner.toLowerCase(), network]
    );
    return Number(r.rows[0].n);
  }

  async findSystemJob(network: Network, preset: string) {
    const r = await this.pool.query("SELECT * FROM jobs WHERE system AND network = $1 AND preset = $2", [network, preset]);
    return (await this.jobsWithSchedules(r.rows))[0] ?? null;
  }

  async updateJob(id: string, p: JobPatch) {
    const sets: string[] = [];
    const vals: unknown[] = [];
    const add = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (p.name !== undefined) add("name", p.name);
    if (p.schedule !== undefined) add("schedule", json(p.schedule));
    if (p.steps !== undefined) add("steps", json(p.steps));
    if (p.assertions !== undefined) add("assertions", json(p.assertions));
    if (p.checkGroups !== undefined) {
      await ensureScoringSchema(this.pool);
      add("check_groups", p.checkGroups?.length ? json(p.checkGroups) : null);
    }
    if (p.public !== undefined) add("public", p.public);
    if (p.state !== undefined) add("state", p.state);
    if (p.stateReason !== undefined) add("state_reason", p.stateReason);
    if (p.perRunCapWei !== undefined) add("per_run_cap_wei", p.perRunCapWei);
    if (sets.length) {
      vals.push(id);
      await this.pool.query(`UPDATE jobs SET ${sets.join(", ")}, updated_at = now() WHERE id = $${vals.length}`, vals);
    }
    const r = await this.pool.query("SELECT * FROM jobs WHERE id = $1", [id]);
    return (await this.jobsWithSchedules(r.rows))[0] ?? null;
  }

  async replaceSchedules(id: string, schedules: ScheduleRow[]) {
    await this.tx(async (c) => {
      await c.query("DELETE FROM schedules WHERE job_id = $1", [id]);
      await insertSchedules(c, id, schedules);
    });
  }

  async dueSchedules(nowSec: number, limit: number) {
    const r = await this.pool.query(
      `SELECT s.* FROM schedules s JOIN jobs j ON j.id = s.job_id
       WHERE j.state = 'active' AND s.next_due_at <= $1
       ORDER BY s.next_due_at LIMIT $2`,
      [at(nowSec), limit]
    );
    if (r.rows.length === 0) return [];
    const ids = [...new Set(r.rows.map((x) => String(x.job_id)))];
    const j = await this.pool.query("SELECT * FROM jobs WHERE id = ANY($1)", [ids]);
    const byId = new Map((await this.jobsWithSchedules(j.rows)).map((x) => [x.id, x]));
    return r.rows.map((row) => ({ job: byId.get(String(row.job_id))!, schedule: toSchedule(row) }));
  }

  async claimSlot(jobId: string, group: string, expectedNext: number, slot: number, next: number) {
    const r = await this.pool.query(
      `UPDATE schedules SET next_due_at = $5, last_slot_at = $4
       WHERE job_id = $1 AND grp = $2 AND next_due_at = $3`,
      [jobId, group, at(expectedNext), at(slot), at(Math.min(next, 253402300799))]
    );
    return (r.rowCount ?? 0) > 0;
  }

  async createRun(n: NewRunRow) {
    const r = await this.pool.query(
      `INSERT INTO runs (job_id, grp, scheduled_for, state, cursor, pass, error, meta, id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (job_id, grp, scheduled_for) DO NOTHING RETURNING *`,
      [n.jobId, n.group, at(n.scheduledFor), n.state, n.cursor ?? 0, n.pass ?? null, n.error ?? null, json(n.meta ?? {}), n.id]
    );
    return r.rows[0] ? toRun(r.rows[0], []) : null;
  }

  async updateRun(id: string, p: RunPatch) {
    const sets: string[] = [];
    const vals: unknown[] = [];
    const add = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (p.state !== undefined) add("state", p.state);
    if (p.cursor !== undefined) add("cursor", p.cursor);
    if (p.pass !== undefined) add("pass", p.pass);
    if (p.error !== undefined) add("error", p.error);
    if (p.meta !== undefined) add("meta", json(p.meta));
    if (!sets.length) return;
    vals.push(id);
    await this.pool.query(`UPDATE runs SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
  }

  async saveStepRun(runId: string, s: StepRunRow) {
    await ensureScoringSchema(this.pool);
    const result = s.result === undefined ? null : JSON.stringify(s.result);
    const capped = result && result.length > 16_000 ? JSON.stringify({ truncated: result.slice(0, 16_000) }) : result;
    await this.pool.query(
      `INSERT INTO step_runs (run_id, idx, step_id, kind, status, chain_status, tx_hash, submitted_at, resolved_at,
                              result, time_to_accepted_ms, rounds, votes, gas_wei, error, outcome, first_outcome, appeal)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (run_id, idx) DO UPDATE SET
         status = $5, chain_status = $6, tx_hash = $7, submitted_at = $8, resolved_at = $9, result = $10,
         time_to_accepted_ms = $11, rounds = $12, votes = $13, gas_wei = $14, error = $15,
         outcome = $16, first_outcome = $17, appeal = $18`,
      [runId, s.idx, s.stepId, s.kind, s.status, s.chainStatus ?? null, s.txHash ?? null,
        s.submittedAt ? at(s.submittedAt) : null, s.resolvedAt ? at(s.resolvedAt) : null, capped,
        s.timeToAcceptedMs ?? null, s.rounds ?? null, json(s.votes), s.gasWei ?? null, s.error ?? null,
        s.outcome ?? null, s.firstOutcome ?? null, json(s.appeal)]
    );
  }

  async claimAppeal(runId: string, idx: number, atSec: number) {
    await ensureScoringSchema(this.pool);
    const r = await this.pool.query(
      "UPDATE step_runs SET appeal = $3 WHERE run_id = $1 AND idx = $2 AND appeal IS NULL RETURNING 1",
      [runId, idx, JSON.stringify({ at: atSec, status: "claimed" })]
    );
    return (r.rowCount ?? 0) > 0;
  }

  async appealJobsActive() {
    const r = await this.pool.query(
      `SELECT 1 FROM jobs WHERE state = 'active' AND NOT (system AND preset = 'heartbeat')
         AND steps @> '[{"appealOnFailure": true}]'::jsonb LIMIT 1`
    );
    return (r.rowCount ?? 0) > 0;
  }

  async createManualRun(n: NewRunRow, nowSec: number, gapSec: number, staleSec: number) {
    return this.tx(async (c) => {
      // Serialize manual starts per job, so two visitors cannot both pass the check.
      await c.query("SELECT pg_advisory_xact_lock(hashtext('manual:' || $1))", [n.jobId]);
      if (await manualBlocked(c, n.jobId, nowSec, gapSec, staleSec)) return null;
      const r = await c.query(
        `INSERT INTO runs (job_id, grp, scheduled_for, state, cursor, pass, error, meta, id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (job_id, grp, scheduled_for) DO NOTHING RETURNING *`,
        [n.jobId, n.group, at(n.scheduledFor), n.state, n.cursor ?? 0, null, null, json(n.meta ?? {}), n.id]
      );
      return r.rows[0] ? toRun(r.rows[0], []) : null;
    });
  }

  async manualRunBlocked(jobId: string, nowSec: number, gapSec: number, staleSec: number) {
    const c = await this.pool.connect();
    try {
      return await manualBlocked(c, jobId, nowSec, gapSec, staleSec);
    } finally {
      c.release();
    }
  }

  async txHashUsed(hash: string) {
    const r = await this.pool.query("SELECT 1 FROM step_runs WHERE lower(tx_hash) = lower($1) LIMIT 1", [hash]);
    return (r.rowCount ?? 0) > 0;
  }

  async getRun(id: string) {
    const r = await this.pool.query("SELECT * FROM runs WHERE id = $1", [id]);
    return (await this.runsWithSteps(r.rows))[0] ?? null;
  }

  async runningRuns(limit: number) {
    const r = await this.pool.query("SELECT * FROM runs WHERE state = 'RUNNING' ORDER BY started_at LIMIT $1", [limit]);
    return this.runsWithSteps(r.rows);
  }

  async listRuns(jobId: string, limit: number) {
    const r = await this.pool.query(
      "SELECT * FROM runs WHERE job_id = $1 ORDER BY scheduled_for DESC, started_at DESC LIMIT $2",
      [jobId, limit]
    );
    return this.runsWithSteps(r.rows);
  }

  async lastDeployAddress(jobId: string, stepId: string) {
    const r = await this.pool.query(
      `SELECT sr.result->>'address' AS address FROM step_runs sr JOIN runs r ON r.id = sr.run_id
       WHERE r.job_id = $1 AND sr.step_id = $2 AND sr.kind = 'deploy'
         AND sr.status IN ('ACCEPTED', 'FINALIZED') AND sr.result ? 'address'
       ORDER BY sr.resolved_at DESC NULLS LAST LIMIT 1`,
      [jobId, stepId]
    );
    return (r.rows[0]?.address as string | undefined) ?? null;
  }

  async dailyRuns(jobId: string, sinceSec: number) {
    const r = await this.pool.query(
      `SELECT to_char(scheduled_for AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
              count(*) FILTER (WHERE state = 'DONE' AND pass) AS passed,
              count(*) FILTER (WHERE state = 'DONE' AND pass = false) AS failed,
              count(*) FILTER (WHERE state = 'SKIPPED') AS skipped
         FROM runs WHERE job_id = $1 AND scheduled_for >= to_timestamp($2) AND grp <> 'manual'
        GROUP BY 1 ORDER BY 1`,
      [jobId, sinceSec]
    );
    return r.rows
      .map((x) => ({ day: x.day as string, passed: Number(x.passed), failed: Number(x.failed), skipped: Number(x.skipped) }))
      .filter((x) => x.passed + x.failed + x.skipped > 0);
  }

  async dailyChecks(jobId: string, sinceSec: number) {
    await ensureScoringSchema(this.pool);
    const r = await this.pool.query(
      `SELECT day, step, coalesce(first_o, final_o) AS first, final_o AS final, count(*)::int AS n FROM (
         SELECT to_char(r.scheduled_for AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, sr.step_id AS step,
                sr.first_outcome AS first_o, coalesce(sr.outcome, ${LEGACY_OUTCOME}) AS final_o
           FROM step_runs sr JOIN runs r ON r.id = sr.run_id
          WHERE r.job_id = $1 AND r.scheduled_for >= to_timestamp($2) AND r.grp <> 'manual'
       ) x GROUP BY 1, 2, 3, 4 ORDER BY 1, 2`,
      [jobId, sinceSec]
    );
    return r.rows.map((x) => ({ day: x.day as string, step: x.step as string, first: x.first as CheckCount["first"], final: x.final as CheckCount["final"], n: Number(x.n) }));
  }

  async consecutiveFailures(jobId: string) {
    const r = await this.pool.query(
      `SELECT count(*)::int AS n FROM runs
       WHERE job_id = $1 AND state = 'DONE' AND pass = false AND grp <> 'manual'
         AND scheduled_for > coalesce((SELECT max(scheduled_for) FROM runs WHERE job_id = $1 AND state = 'DONE' AND pass AND grp <> 'manual'), '-infinity')`,
      [jobId]
    );
    return Number(r.rows[0].n);
  }

  async unsettled(network: Network, untilSec: number, maxLines: number, opts: { feeLines?: boolean } = {}) {
    const r = await this.pool.query(
      `SELECT * FROM (
         SELECT sr.run_id, sr.idx, r.job_id, j.pool_id, coalesce(sr.gas_wei, 0)::text AS amount, sr.resolved_at,
                sr.settled_in, sr.charge_outcome, sr.charge_attempts, sr.gas_wei, r.scheduled_for,
                j.per_run_cap_wei::text AS cap,
                sr.idx = (SELECT min(s2.idx) FROM step_runs s2 WHERE s2.run_id = sr.run_id AND s2.tx_hash IS NOT NULL) AS run_fee
         FROM step_runs sr JOIN runs r ON r.id = sr.run_id JOIN jobs j ON j.id = r.job_id
         WHERE j.network = $1 AND NOT j.system AND r.state <> 'RUNNING'
           AND r.grp <> 'manual' -- a visitor's "Run now" was paid by the visitor, never the pool
       ) x
       WHERE x.settled_in IS NULL AND (x.gas_wei > 0 OR ($5 AND x.run_fee))
         AND x.charge_outcome IS DISTINCT FROM 'CHARGED' AND x.charge_attempts < $3
         AND x.resolved_at IS NOT NULL AND x.resolved_at < $2
       ORDER BY x.scheduled_for, x.run_id, x.idx LIMIT $4`,
      [network, at(untilSec), MAX_CHARGE_ATTEMPTS, maxLines, !!opts.feeLines]
    );
    return r.rows.map((x) => ({
      runId: String(x.run_id), idx: Number(x.idx), jobId: String(x.job_id), poolId: x.pool_id as string, amountWei: x.amount as string,
      runFee: x.run_fee === true, capWei: (x.cap as string | null) ?? null,
    }));
  }

  async recordSettlement(network: Network, untilSec: number, lines: ChargeLine[], minOnchainId: bigint) {
    return this.tx(async (c) => {
      const total = lines.reduce((s, l) => s + BigInt(l.amountWei), BigInt(0));
      // One pool contract serves Bradbury and Clarke: its settlement ids are shared, so number
      // past the last of ANY network (Studio never settles).
      const prev = await c.query("SELECT coalesce(max(onchain_id), 0)::text AS m FROM settlements");
      const r = await c.query("INSERT INTO settlements (network, period_end, total_wei) VALUES ($1,$2,$3) RETURNING id", [
        network, at(untilSec), total.toString(),
      ]);
      const id = Number(r.rows[0].id);
      let onchainId = BigInt(prev.rows[0].m) + BigInt(1);
      if (onchainId < minOnchainId) onchainId = minOnchainId;
      await c.query("UPDATE settlements SET onchain_id = $2 WHERE id = $1", [id, onchainId.toString()]);
      let line = 0;
      for (const l of lines) {
        await c.query(
          "INSERT INTO settlement_lines (settlement_id, line, run_id, idx, job_id, amount_wei) VALUES ($1,$2,$3,$4,$5,$6)",
          [id, line++, l.runId, l.idx, l.jobId, l.amountWei]
        );
        await c.query("UPDATE step_runs SET settled_in = $1 WHERE run_id = $2 AND idx = $3", [id, l.runId, l.idx]);
      }
      return { id, onchainId };
    });
  }

  async finishSettlement(
    id: number,
    r: { ok: boolean; txHash: string | null; error: string | null; outcomes?: LineOutcome[]; chargedWei?: string; keepLocked?: boolean }
  ) {
    await this.tx(async (c) => {
      await c.query("UPDATE settlements SET status = $2, tx_hash = $3, error = $4, charged_wei = $5 WHERE id = $1", [
        id, r.ok ? "SENT" : "FAILED", r.txHash, r.error, r.chargedWei ?? null,
      ]);
      if (!r.ok) {
        // A sent tx with an unknown outcome keeps its lines locked (a human
        // checks the explorer); otherwise nothing moved: release them.
        if (r.keepLocked) return;
        await c.query("UPDATE step_runs SET settled_in = NULL WHERE settled_in = $1", [id]);
        return;
      }
      const lines = await c.query("SELECT line, run_id, idx FROM settlement_lines WHERE settlement_id = $1 ORDER BY line", [id]);
      for (const l of lines.rows) {
        const o = r.outcomes?.[Number(l.line)];
        if (o?.charged) {
          await c.query("UPDATE settlement_lines SET outcome = 'CHARGED' WHERE settlement_id = $1 AND line = $2", [id, l.line]);
          await c.query("UPDATE step_runs SET charge_outcome = 'CHARGED' WHERE run_id = $1 AND idx = $2", [l.run_id, l.idx]);
        } else {
          // Skipped (or no event seen): moved nothing. Retry later, a bounded number of times.
          const reason = o?.reason ?? "no event";
          await c.query("UPDATE settlement_lines SET outcome = 'SKIPPED', skip_reason = $3 WHERE settlement_id = $1 AND line = $2", [id, l.line, reason]);
          await c.query(
            `UPDATE step_runs SET settled_in = NULL, charge_attempts = charge_attempts + 1, charge_outcome = $3
             WHERE run_id = $1 AND idx = $2`,
            [l.run_id, l.idx, `SKIPPED:${reason}`]
          );
        }
      }
    });
  }
}

let repo: Repo | null = null;
export function getRepo(): Repo {
  repo ??= new PgRepo();
  return repo;
}
