// SHARED CONTRACT for GenLayer Uptime (a generic paid cron for GenLayer).
// Several workstreams code against this file: the backend (lib/jobs/*,
// app/api/*), the jobs UI and the UI shell. Change it only by agreement.
//
// A Job runs its steps in order on `schedule`. A step with its own
// `schedule` runs on that schedule instead, independently (e.g. deploy
// hourly, call the deployed address every 5 minutes). Schedules are
// `everyMinutes` (>= 5) or a 5-field UTC `cron` (fires at most every 5 min).
//
// `contract` is a 0x address or "$<stepId>.address": the contract created by
// that deploy step in the same run, else by its latest accepted run.
// String args may use placeholders, expanded per run:
//   {{job_id}} {{run_id}} {{slot}} (unix seconds) {{relayer}} (the signer)
// EVM steps ("evm-write", "evm-read") run on the GenLayer Testnet Chain, the EVM
// chain under Bradbury (chain 4221); only Bradbury jobs may have them. `method` is
// a Solidity signature: "beat(string,uint256)", or for a read with its return
// types "beaten(address,string,uint256) returns (bool)". `contract` is a 0x address.
// An evm-read records { value, block, blockAgeSec, baseFeeGwei }; an evm-write
// { block, gasUsed, gasPriceGwei, baseFeeGwei }.
// Assertions run on a step's recorded `result` (dot `path`, e.g.
// "result.ok"); a run passes when every step succeeded and every assertion
// on a step of that run holds.
//
// Check groups (`checkGroups`, lib/jobs/scoring.ts) score a job's steps in named sets, each with
// an optional target: a day is green when at least `target` % of the group's network outcomes
// succeeded, amber below it, red under 50% (or nothing succeeded). Failures on Uptime's side
// (never sent, never read back) are left out of every score and shown apart. The job's headline
// status is the groups with `headline` (default true). No groups = one group "All", every step,
// target 100. A GenLayer write with `appealOnFailure` is appealed once when it ends with no
// majority or a timeout; its first try and its result after the appeal are both kept.

// "clarke" (GenLayer Clarke, the second consensus deployment on chain 4221) runs system jobs
// only for now (the Clarke Heartbeat): user jobs are refused there (spec.ts).
export type Network = "studio" | "bradbury" | "clarke";

export type Schedule = { everyMinutes?: number; cron?: string }; // min 5 min

export type Step =
  | {
      id: string;
      kind: "write";
      contract: string /* address or '$<stepId>.address' */;
      method: string;
      args: unknown[];
      value?: string;
      schedule?: Schedule;
      /** Appeal once when the tx ends UNDETERMINED or in a timeout (Bradbury, Clarke). */
      appealOnFailure?: boolean;
    }
  | { kind: "deploy"; id: string; code?: string; preset?: string; args: unknown[]; schedule?: Schedule }
  | { kind: "read"; id: string; contract: string; method: string; args: unknown[]; schedule?: Schedule }
  | { kind: "evm-write"; id: string; contract: string; method: string; args: unknown[]; schedule?: Schedule }
  | { kind: "evm-read"; id: string; contract: string; method: string; args: unknown[]; schedule?: Schedule };

/** A named set of a job's steps, scored together. */
export type CheckGroup = {
  id: string; // letters, digits, - or _; unique in the job
  name: string;
  steps: string[]; // step ids; each step is in exactly one group (its assertions count with it)
  target?: number; // % (0-100) of network outcomes that must succeed for a green day; absent = tracked only
  headline?: boolean; // counts toward the job's status (default true)
};

/** How one check (a step of a run) ended: ok, a network failure, Uptime's own failure, or not yet decided. */
export type CheckOutcome = "ok" | "fail" | "ours" | "pending";

export type Assertion = {
  step: string;
  path?: string;
  op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | "exists";
  expected?: unknown;
};

// Where a job is in its life, for the UI. `paused` above stays true for every
// job that is not scheduling; this says why: never started (a Bradbury draft
// waiting for its pool), paused, stopped by the scheduler (errored), or
// scheduling but skipping runs because its pool cannot cover the next one.
export type JobLifecycle = "draft" | "active" | "unfunded" | "paused" | "errored";

export type Job = {
  id: string;
  owner: string;
  name: string;
  network: Network;
  schedule: Schedule;
  steps: Step[];
  assertions: Assertion[];
  checkGroups?: CheckGroup[]; // absent = one group "All"
  poolId?: string;
  paused: boolean;
  state?: JobLifecycle; // absent from older backends: fall back to `paused`
  stateReason?: string;
  preset?: string;
  public?: boolean;
  createdAt: string;
};

export type StepRun = {
  stepId: string;
  txHash?: string;
  status: "PENDING" | "ACCEPTED" | "FINALIZED" | "UNDETERMINED" | "TIMEOUT" | "SUBMIT_FAILED" | "ERROR";
  result?: unknown;
  timeToAcceptedMs?: number;
  gasGen?: string;
  error?: string;
  outcome?: CheckOutcome; // scored when decided (lib/jobs/scoring.ts)
  firstOutcome?: CheckOutcome; // before an appeal on failure; absent = not appealed
  appealed?: { at: string; error?: string }; // appealOnFailure: when it was filed, or why it was refused
};

// `skipped`: the scheduler refused this slot (why); `unfunded`: because the
// pool could not cover it. A skipped run has pass === null but is NOT running.
// `manual`: an extra run a visitor started with "Run now", signed and paid by
// their own wallet `by` (never the job's pool).
export type Run = {
  id: string;
  jobId: string;
  startedAt: string;
  steps: StepRun[];
  pass: boolean | null;
  skipped?: string;
  unfunded?: boolean;
  manual?: { by: string };
  // Per check group: how this run's checks in it ended ("fail" if any failed, else "ours" if any
  // was ours, else "pending" while one is undecided, else "ok"). Absent from older backends.
  groups?: Record<string, CheckOutcome>;
};
