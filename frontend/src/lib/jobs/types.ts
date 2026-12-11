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
    }
  | { kind: "deploy"; id: string; code?: string; preset?: string; args: unknown[]; schedule?: Schedule }
  | { kind: "read"; id: string; contract: string; method: string; args: unknown[]; schedule?: Schedule }
  | { kind: "evm-write"; id: string; contract: string; method: string; args: unknown[]; schedule?: Schedule }
  | { kind: "evm-read"; id: string; contract: string; method: string; args: unknown[]; schedule?: Schedule };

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
};
