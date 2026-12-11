// The generic scheduler/executor, in the Heartbeat's two-phase shape:
//   dispatch   find due schedule groups, gate them, start a run: execute
//              reads at once, SUBMIT the first write/deploy, return. Never
//              waits on consensus (60 s function limit).
//   reconcile  read back every pending tx; measure decided ones from chain
//              timestamps; when a step succeeds, start the run's next step.
// A run's steps execute in order, so a later step can use what an earlier
// one produced ("$deploy.address"). Both phases are bounded by a time
// budget; leftovers are picked up next call (due stays due, PENDING stays).

import { formatEther } from "viem";
import { isPaid } from "@/lib/chains";
import type { ChainClient, ChainTx } from "./chain";
import type { EvmBlock, EvmClient, EvmReceipt } from "./evm";
import { runGate, type GateDeps } from "./gate";
import { toJob, type JobRow, type RunRow, type StepRunRow } from "./internal";
import { newId, poolIdFor } from "./ids";
import { dueSlot, initialSchedule, toSpec } from "./schedule";
import type { Repo } from "./repo";
import { MANUAL_GROUP } from "./manualPlan";
import { callRefusal } from "./targets";
import { CHAIN_HEARTBEAT_PRESET, chainHeartbeatSteps } from "./presets";
import { HEARTBEAT_LABEL, HEARTBEAT_OFFSET_SEC, isHeartbeatNet, type HeartbeatNet } from "@/lib/heartbeat/networks";
import {
  consensusOutcome, expand, groupsOf, jsonSafe, MissingDeploy, OK_STATUSES, runPass, sendsValue, settledStatus, stepStatus,
  toCalldata, VALUE_REFUSED, type Group,
} from "./spec";
import type { Job, Network, Run, Step, StepRun } from "./types";
import { checkGroupsOf, runGroups, stepOutcome } from "./scoring";
import { HEARTBEAT_GROUPS } from "@/lib/heartbeat/groups";
import { POOL } from "@/lib/heartbeat/probes";

export const RUN_TIMEOUT_SEC = 6 * 3600;
/** How long dispatch waits for an EVM call's receipt before leaving it to reconcile. */
export const EVM_RECEIPT_WAIT_MS = 15_000;
/** An EVM call with no receipt after this long is a TIMEOUT (dropped, or never mined). */
export const EVM_TIMEOUT_SEC = 30 * 60;
const HEARTBEAT = "heartbeat";

export interface ExecutorDeps {
  repo: Repo;
  gate: GateDeps;
  clientFor: (n: Network) => ChainClient;
  relayerFor: (n: Network) => string;
  /** EVM steps (GenLayer Testnet Chain), signed by the Bradbury relayer. Absent = EVM steps error. */
  evm?: () => EvmClient;
  nowSec: () => number;
  // Deploy presets per network, by name (deploy steps with `preset` instead of
  // `code`). Each network gets the build for its GenVM (contracts/build/<target>/).
  deployPresets: Partial<Record<Network, Record<string, string>>>;
  // Heartbeat example jobs (Bradbury, Clarke): submit one tick of that network through the
  // runner, which grades it in its own store (heartbeat_probes). `skipped` = nothing was sent
  // (Clarke's overlay not open): the run is SKIPPED, not failed.
  heartbeatTick?: (
    net: HeartbeatNet
  ) => Promise<
    | { tick: number; probes: { kind: string; qid?: string; txHash?: string; status?: string; error?: string }[] }
    | { skipped: string }
  >;
  // Why `n` takes no GenLayer transactions right now (Clarke before its overlay opens), or null.
  // Checked before every scheduled run; a refusal = a SKIPPED run, nothing sent.
  networkClosed?: (n: Network) => Promise<string | null>;
  // Bradbury/Clarke pass-through cost per tx, in wei (0 = free).
  runCostWei?: () => bigint;
  // Called once EVERY run is decided, pass or fail (email alerts: a failure may
  // alert, a pass may send the recovery email). Must not throw.
  onRunDecided?: (job: Job, run: Run, consecutiveFailures: number) => Promise<void>;
  budgetMs?: number;
}

/** Save a step run, scoring it once decided (scoring.ts: ok / fail / ours). */
async function saveStep(deps: Pick<ExecutorDeps, "repo">, job: Pick<JobRow, "assertions">, runId: string, sr: StepRunRow): Promise<void> {
  if (sr.status === "PENDING") delete sr.outcome;
  else sr.outcome = stepOutcome(sr, job.assertions);
  await deps.repo.saveStepRun(runId, sr);
}

function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 300);
}

export interface DispatchReport {
  due: number;
  started: number;
  skipped: number;
  missedSlots: number;
  details: { jobId: string; group: string; slot: number; outcome: string; reason?: string }[];
}

export async function dispatchDue(deps: ExecutorDeps, limit = 100): Promise<DispatchReport> {
  const t0 = Date.now();
  const budget = deps.budgetMs ?? 40_000;
  const { repo } = deps;
  const items = await repo.dueSchedules(deps.nowSec(), limit);
  const rep: DispatchReport = { due: items.length, started: 0, skipped: 0, missedSlots: 0, details: [] };

  for (const { job, schedule } of items) {
    if (Date.now() - t0 > budget) break;
    const ds = dueSlot(schedule, deps.nowSec());
    if (!ds) continue;
    if (!(await repo.claimSlot(job.id, schedule.action, schedule.nextDueAt, ds.slot, ds.next))) continue;
    rep.missedSlots += ds.missed;
    const note = (outcome: string, reason?: string) =>
      rep.details.push({ jobId: job.id, group: schedule.action, slot: ds.slot, outcome, reason });

    const group = groupsOf(job).find((g) => g.key === schedule.action);
    if (!group) {
      note("skipped", "schedule group no longer exists");
      continue;
    }

    // The gate runs on EVERY run, not only at create: a wallet removed from the
    // Studio allowlist, a drained or paused pool, a foreign pool owner — all
    // stop the job at its very next slot.
    const gate = await runGate(job, deps.gate);
    if (!gate.ok) {
      await repo.createRun({
        id: newId(), jobId: job.id, group: group.key, scheduledFor: ds.slot, state: "SKIPPED", error: gate.reason,
        ...(gate.unfunded ? { meta: { unfunded: true } } : {}),
      });
      if (gate.fatal) await repo.updateJob(job.id, { state: gate.state ?? "errored", stateReason: gate.reason });
      // Still scheduled, but out of funds: the reason marks it for the UI.
      else if (gate.unfunded && job.stateReason !== gate.reason) await repo.updateJob(job.id, { stateReason: gate.reason });
      rep.skipped++;
      note("skipped", gate.reason);
      continue;
    }

    if (job.stateReason && job.state === "active") await repo.updateJob(job.id, { stateReason: null });

    if (job.system && job.preset === HEARTBEAT) {
      await dispatchHeartbeat(deps, job, group, ds.slot);
      rep.started++;
      note("started");
      continue;
    }

    const closed = deps.networkClosed ? await deps.networkClosed(job.network) : null;
    if (closed) {
      await repo.createRun({ id: newId(), jobId: job.id, group: group.key, scheduledFor: ds.slot, state: "SKIPPED", error: closed });
      rep.skipped++;
      note("skipped", closed);
      continue;
    }

    const run = await repo.createRun({ id: newId(), jobId: job.id, group: group.key, scheduledFor: ds.slot, state: "RUNNING" });
    if (!run) continue; // already dispatched (overlapping dispatcher)
    rep.started++;
    note("started");
    await advance(deps, job, group, run);
  }
  return rep;
}

// ---------------------------------------------------------------------------

function ctxFor(deps: ExecutorDeps, job: JobRow, group: Group, run: RunRow) {
  return {
    jobId: job.id,
    runId: `${group.key}:${run.scheduledFor}`,
    slot: run.scheduledFor,
    relayer: deps.relayerFor(job.network),
  };
}

async function resolveDeployed(deps: ExecutorDeps, job: JobRow, group: Group, run: RunRow, refs: string[]) {
  const map = new Map<string, string>();
  for (const id of refs) {
    const i = group.steps.findIndex((s) => s.id === id);
    const mine = i >= 0 ? run.steps.find((s) => s.idx === i) : undefined;
    const addr = (mine?.result as { address?: string } | undefined)?.address ?? (await deps.repo.lastDeployAddress(job.id, id));
    if (addr) map.set(id, addr);
  }
  return map;
}

function refsOf(step: Step): string[] {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      const m = /^\$([A-Za-z0-9][A-Za-z0-9_-]{0,31})\.address$/.exec(v);
      if (m) out.add(m[1]);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk("contract" in step ? step.contract : undefined);
  walk(step.args);
  return [...out];
}

function txHashOf(v: unknown): `0x${string}` {
  if (typeof v === "string" && v.startsWith("0x")) return v as `0x${string}`;
  throw new Error("node returned no transaction hash");
}

async function finish(deps: ExecutorDeps, job: JobRow, run: RunRow, error: string | null = null) {
  const pass = runPass(run.steps, job.assertions, true);
  await deps.repo.updateRun(run.id, { state: "DONE", pass, error });
  await runDecided(deps, job, run.id);
}

async function runDecided(deps: ExecutorDeps, job: JobRow, runId: string) {
  if (!deps.onRunDecided) return;
  try {
    const run = await deps.repo.getRun(runId);
    if (!run || run.state !== "DONE") return;
    await deps.onRunDecided(toJob(job), toPublicRun(run, job), await deps.repo.consecutiveFailures(job.id));
  } catch {
    // alerts never break the scheduler
  }
}

const gweiOf = (wei: bigint | null | undefined) => (wei == null ? undefined : Number(wei) / 1e9);

function evmReadResult(value: unknown, block: EvmBlock, nowSec: number) {
  return {
    value: jsonSafe(value),
    block: Number(block.number),
    blockAgeSec: Math.max(0, nowSec - Number(block.timestamp)),
    ...(block.baseFeePerGas != null ? { baseFeeGwei: gweiOf(block.baseFeePerGas) } : {}),
  };
}

/** Fill an EVM call's step run from its receipt. */
export function measureEvm(sr: StepRunRow, r: EvmReceipt, extra: { inclusionMs?: number; baseFeePerGas?: bigint | null }, nowSec: number) {
  sr.status = r.status === "success" ? "ACCEPTED" : "ERROR";
  if (r.status !== "success") sr.error = "the call reverted";
  sr.resolvedAt = nowSec;
  sr.gasWei = (r.gasUsed * r.effectiveGasPrice).toString();
  if (extra.inclusionMs !== undefined) sr.timeToAcceptedMs = extra.inclusionMs;
  sr.result = {
    block: Number(r.blockNumber),
    gasUsed: Number(r.gasUsed),
    gasPriceGwei: gweiOf(r.effectiveGasPrice),
    ...(extra.baseFeePerGas != null ? { baseFeeGwei: gweiOf(extra.baseFeePerGas) } : {}),
    ...(extra.inclusionMs !== undefined ? { inclusionMs: extra.inclusionMs } : {}),
  };
}

// Execute the run's steps from its cursor until one has to wait on consensus.
export async function advance(deps: ExecutorDeps, job: JobRow, group: Group, run: RunRow): Promise<void> {
  const client = deps.clientFor(job.network);
  const now = deps.nowSec;
  for (let i = run.cursor; i < group.steps.length; i++) {
    const step = group.steps[i];
    const sr: StepRunRow = { idx: i, stepId: step.id, kind: step.kind, status: "PENDING", submittedAt: now(), resolvedAt: null };
    let call: { address?: `0x${string}`; args: unknown[] };
    try {
      const deployed = await resolveDeployed(deps, job, group, run, refsOf(step));
      const c = { ...ctxFor(deps, job, group, run), deployed: (id: string) => deployed.get(id) };
      call = {
        address: "contract" in step ? (expand(step.contract, c) as `0x${string}`) : undefined,
        args: toCalldata(expand(step.args, c)) as unknown[],
      };
    } catch (e) {
      Object.assign(sr, { status: "ERROR", error: errMsg(e), resolvedAt: now() });
      if (!(e instanceof MissingDeploy)) sr.error = `bad arguments: ${sr.error}`;
      return saveAndFinish(deps, job, run, sr);
    }

    if (step.kind === "evm-read") {
      const t = Date.now();
      try {
        if (!deps.evm) throw new Error("EVM steps are not configured on this server");
        const { value, block } = await deps.evm().read({ address: call.address!, method: step.method, args: call.args });
        Object.assign(sr, { status: "ACCEPTED", result: evmReadResult(value, block, now()), timeToAcceptedMs: Date.now() - t, resolvedAt: now() });
      } catch (e) {
        Object.assign(sr, { status: "ERROR", error: errMsg(e), resolvedAt: now() });
        return saveAndFinish(deps, job, run, sr);
      }
      await saveStep(deps, job, run.id, sr);
      run.steps.push(sr);
      continue;
    }

    if (step.kind === "read") {
      const t = Date.now();
      try {
        const v = await client.readContract({ address: call.address!, functionName: step.method, args: call.args });
        Object.assign(sr, { status: "ACCEPTED", result: jsonSafe(v), timeToAcceptedMs: Date.now() - t, resolvedAt: now() });
      } catch (e) {
        Object.assign(sr, { status: "ERROR", error: errMsg(e), resolvedAt: now() });
        return saveAndFinish(deps, job, run, sr);
      }
      await saveStep(deps, job, run.id, sr);
      run.steps.push(sr);
      continue;
    }

    // Hard checks before anything is signed: they also stop jobs stored before
    // the rules existed. Never send the relayer's GEN, and never let a user job
    // act as the relayer against a system contract or another job's record.
    const refused =
      step.kind === "write" && sendsValue(step.value)
        ? VALUE_REFUSED
        : job.system
          ? null
          : callRefusal(job, step, call.address, call.args, deps.relayerFor(job.network));
    if (refused) {
      Object.assign(sr, { status: "ERROR", error: `refused: ${refused}`, resolvedAt: now() });
      return saveAndFinish(deps, job, run, sr);
    }

    if (step.kind === "evm-write") {
      if (!deps.evm) {
        Object.assign(sr, { status: "ERROR", error: "EVM steps are not configured on this server", resolvedAt: now() });
        return saveAndFinish(deps, job, run, sr);
      }
      const evm = deps.evm();
      let sent: Awaited<ReturnType<EvmClient["send"]>>;
      try {
        sent = await evm.send({ address: call.address!, method: step.method, args: call.args });
      } catch (e) {
        Object.assign(sr, { status: "SUBMIT_FAILED", error: errMsg(e), resolvedAt: now() });
        return saveAndFinish(deps, job, run, sr);
      }
      sr.txHash = sent.hash;
      const t = Date.now();
      const receipt = await evm.receipt(sent.hash, EVM_RECEIPT_WAIT_MS).catch(() => null);
      if (!receipt) {
        // Not mined yet: reconcile reads the receipt and carries on from here.
        sr.result = sent.baseFeePerGas != null ? { baseFeeGwei: gweiOf(sent.baseFeePerGas) } : undefined;
        await saveStep(deps, job, run.id, sr);
        await deps.repo.updateRun(run.id, { cursor: i });
        return;
      }
      measureEvm(sr, receipt, { inclusionMs: Date.now() - t, baseFeePerGas: sent.baseFeePerGas }, now());
      if (sr.status !== "ACCEPTED") return saveAndFinish(deps, job, run, sr);
      await saveStep(deps, job, run.id, sr);
      run.steps.push(sr);
      continue;
    }

    try {
      if (step.kind === "deploy") {
        const code = step.code ?? deps.deployPresets[job.network]?.[step.preset ?? ""];
        if (!code) throw new Error(`unknown deploy preset "${step.preset}"`);
        sr.txHash = await client.deployContract({ code, args: call.args });
      } else {
        sr.txHash = txHashOf(
          await client.writeContract({
            address: call.address!,
            functionName: step.method,
            args: call.args,
            value: BigInt(0), // steps never carry value (refused above)
          })
        );
      }
    } catch (e) {
      // A submit that never reached the chain is itself a measurement.
      Object.assign(sr, { status: "SUBMIT_FAILED", error: errMsg(e), resolvedAt: now() });
      return saveAndFinish(deps, job, run, sr);
    }
    await saveStep(deps, job, run.id, sr);
    await deps.repo.updateRun(run.id, { cursor: i });
    return; // wait for consensus; reconcile continues from here
  }
  await finish(deps, job, run);
}

async function saveAndFinish(deps: ExecutorDeps, job: JobRow, run: RunRow, sr: StepRunRow) {
  await saveStep(deps, job, run.id, sr);
  run.steps.push(sr);
  await finish(deps, job, run, sr.error ?? null);
}

// ---------------------------------------------------------------------------

const AGREE_VOTES = new Set(["AGREE", "FINISHED_WITH_RETURN", "FINISHED_WITH_ERROR"]);
const DISAGREE_VOTES = new Set(["DISAGREE", "NONDET_DISAGREE", "DETERMINISTIC_VIOLATION"]);

function votes(tx: ChainTx): StepRunRow["votes"] {
  const names = tx.lastRound?.validatorVotesName;
  if (!names?.length) return undefined;
  const v = { agree: 0, disagree: 0, timeout: 0, other: 0 };
  for (const n of names) {
    // Since Phase 2 a vote is named by the result the validator agreed to
    // (FINISHED_WITH_RETURN/ERROR); a mismatch is NONDET_DISAGREE or
    // DETERMINISTIC_VIOLATION. AGREE/DISAGREE are the pre-Phase 2 names.
    if (AGREE_VOTES.has(n)) v.agree++;
    else if (DISAGREE_VOTES.has(n)) v.disagree++;
    else if (n === "TIMEOUT") v.timeout++;
    else v.other++;
  }
  return v;
}

function deployedAddress(tx: ChainTx): string | null {
  const a = tx.txDataDecoded?.contractAddress ?? tx.recipient ?? tx.to_address;
  return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) ? a : null;
}

// Fill a step run from a decided tx. Returns false while undecided.
export function measure(sr: StepRunRow, tx: ChainTx, costWei: bigint): boolean {
  const chain = String(tx.statusName ?? tx.status ?? "");
  // FINALIZED alone is not agreement: the consensus outcome decides (spec.ts).
  const outcome = consensusOutcome(tx);
  const status = stepStatus(chain, outcome);
  if (!status) return false;
  sr.status = status;
  sr.chainStatus = chain;
  if (status === "UNDETERMINED" && chain !== "UNDETERMINED") sr.error = "validators did not reach a majority";
  else if (status === "TIMEOUT" && settledStatus(chain, outcome) !== chain) sr.error = "validators timed out";
  sr.resolvedAt = Math.floor(Date.now() / 1000);
  const created = Number(tx.createdTimestamp ?? 0);
  const lastVote = Number(tx.lastVoteTimestamp ?? 0);
  if (OK_STATUSES.has(status) && created > 0 && lastVote >= created) sr.timeToAcceptedMs = (lastVote - created) * 1000;
  sr.rounds = Number(tx.numOfRounds ?? 0) || undefined;
  sr.votes = votes(tx);
  if (costWei > BigInt(0)) sr.gasWei = costWei.toString();
  const execution = tx.txExecutionResultName ?? null;
  if (OK_STATUSES.has(status) && execution === "FINISHED_WITH_ERROR") sr.error = "contract execution raised an error";
  if (sr.kind === "deploy") {
    const address = deployedAddress(tx);
    sr.result = { address, execution };
  } else if (sr.kind === "write") {
    // The return value of a write is not reliably exposed by the node's tx
    // view; record the execution outcome, and use a read step for values.
    sr.result = { execution };
  }
  return true;
}

export interface ReconcileReport {
  checked: number;
  decided: number;
  finished: number;
  pending: number;
}

export async function reconcile(deps: ExecutorDeps, limit = 200): Promise<ReconcileReport> {
  const t0 = Date.now();
  const budget = deps.budgetMs ?? 40_000;
  const { repo } = deps;
  const runs = await repo.runningRuns(limit);
  const jobs = new Map<string, JobRow | null>();
  const rep: ReconcileReport = { checked: 0, decided: 0, finished: 0, pending: 0 };

  for (const run of runs) {
    if (Date.now() - t0 > budget) break;
    if (!jobs.has(run.jobId)) jobs.set(run.jobId, await repo.getJob(run.jobId));
    const job = jobs.get(run.jobId);
    if (!job) {
      await repo.updateRun(run.id, { state: "DONE", pass: false, error: "job deleted" });
      continue;
    }
    const manual = run.group === MANUAL_GROUP;
    const client = deps.clientFor(job.network);
    // A manual run was paid by the visitor's wallet: it costs the pool nothing.
    const cost = isPaid(job.network) && !job.system && !manual ? (deps.runCostWei?.() ?? BigInt(0)) : BigInt(0);
    let failed: StepRunRow | null = null;
    let progressed = false;

    if (manual && run.steps.every((s) => s.status !== "PENDING")) {
      // Waiting on the visitor's browser, not on the chain.
      if (await abandonManual(deps, job, run)) rep.finished++;
      continue;
    }

    for (const sr of run.steps.filter((s) => s.status === "PENDING")) {
      rep.checked++;
      if (sr.kind === "evm-write") {
        let r: EvmReceipt | null = null;
        let readErr: string | undefined;
        try {
          r = deps.evm ? await deps.evm().receipt(sr.txHash as `0x${string}`, 0) : null;
        } catch (e) {
          readErr = errMsg(e);
        }
        if (r) {
          const baseFee = (sr.result as { baseFeeGwei?: number } | undefined)?.baseFeeGwei;
          measureEvm(sr, r, { baseFeePerGas: baseFee == null ? null : BigInt(Math.round(baseFee * 1e9)) }, deps.nowSec());
        } else if (deps.nowSec() - (sr.submittedAt ?? run.startedAt) > EVM_TIMEOUT_SEC) {
          Object.assign(sr, { status: "TIMEOUT", error: readErr ?? `no receipt after ${EVM_TIMEOUT_SEC / 60} min`, resolvedAt: deps.nowSec() });
        } else {
          rep.pending++;
          continue;
        }
        rep.decided++;
        progressed = true;
        await saveStep(deps, job, run.id, sr);
        if (!OK_STATUSES.has(sr.status) || sr.error) failed = sr;
        continue;
      }
      let tx: ChainTx | undefined;
      let readErr: string | undefined;
      try {
        tx = await client.getTransaction({ hash: sr.txHash as `0x${string}` });
      } catch (e) {
        readErr = errMsg(e);
      }
      // Appealed on failure: wait for the appeal's own round (more rounds than before it).
      const waitingAppeal = !!tx && !!sr.appeal && !sr.appeal.error && !appealDecided(sr, tx);
      if (!tx || waitingAppeal || !measure(sr, tx, cost)) {
        if (deps.nowSec() - (sr.submittedAt ?? run.startedAt) > RUN_TIMEOUT_SEC) {
          Object.assign(sr, { status: "TIMEOUT", error: readErr ?? "no decision after 6h", resolvedAt: deps.nowSec() });
        } else {
          rep.pending++;
          continue;
        }
      }
      if (sr.appeal?.bondWei) sr.gasWei = (BigInt(sr.gasWei ?? 0) + (job.system ? BigInt(0) : BigInt(sr.appeal.bondWei))).toString();
      if (!manual && tx && (await maybeAppeal(deps, client, job, run.id, sr, tx))) {
        await saveStep(deps, job, run.id, sr);
        rep.pending++;
        continue;
      }
      rep.decided++;
      progressed = true;
      await saveStep(deps, job, run.id, sr);
      if (!OK_STATUSES.has(sr.status) || sr.error) failed = sr;
    }
    if (!progressed) continue;

    if (manual) {
      // Never advance a manual run here: its next step is the visitor's to sign
      // (lib/jobs/manual.ts). Finish it on a failure; otherwise wait for them.
      if (failed) {
        await finishManual(deps, job, run, failed.error ?? `step "${failed.stepId}" ended ${failed.status}`);
        rep.finished++;
      } else if (run.steps.every((s) => s.status !== "PENDING") && (await abandonManual(deps, job, run))) {
        rep.finished++;
      }
      continue;
    }

    const isHeartbeat = job.system && job.preset === HEARTBEAT;
    if (isHeartbeat) {
      if (run.steps.every((s) => s.status !== "PENDING")) {
        const pass = run.steps.every((s) => OK_STATUSES.has(s.status) && !s.error);
        await repo.updateRun(run.id, { state: "DONE", pass });
        await runDecided(deps, job, run.id);
        rep.finished++;
      }
      continue;
    }
    if (failed) {
      await finish(deps, job, run, failed.error ?? `step "${failed.stepId}" ended ${failed.status}`);
      rep.finished++;
      continue;
    }
    const group = groupsOf(job).find((g) => g.key === run.group);
    if (!group) {
      await finish(deps, job, run, "schedule group no longer exists");
      rep.finished++;
      continue;
    }
    // The current step succeeded: carry on with the next one.
    run.cursor += 1;
    await repo.updateRun(run.id, { cursor: run.cursor });
    await advance(deps, job, group, run);
    const after = await repo.getRun(run.id);
    if (after?.state === "DONE") rep.finished++;
  }
  return rep;
}

// ---------------------------------------------------------------------------
// Appeal on failure (a write step's `appealOnFailure`): when its tx ends with no majority or a
// timeout, appeal it once, while the decision is still open (before FINALIZED). The step stays
// PENDING until the appeal's round is decided; its first try is kept in `firstOutcome`. The bond
// is part of the step's cost (charged to the job's pool like its other transactions).

/** Stored statuses an appeal on failure is filed on: decided, not finalized, and not a pass. */
export const APPEAL_ON = new Set(["UNDETERMINED", "LEADER_TIMEOUT", "VALIDATORS_TIMEOUT"]);

/** True once the appealed tx has a decided round after the appeal, or is final. */
export function appealDecided(sr: StepRunRow, tx: ChainTx): boolean {
  const chain = String(tx.statusName ?? tx.status ?? "");
  if (chain === "FINALIZED") return true;
  return Number(tx.numOfRounds ?? 0) > (sr.appeal?.rounds ?? 0) && stepStatus(chain, consensusOutcome(tx)) !== null;
}

function appealsOnFailure(job: Pick<JobRow, "steps">, stepId: string): boolean {
  const step = job.steps.find((x) => x.id === stepId);
  return step?.kind === "write" && step.appealOnFailure === true;
}

/**
 * `sr` was just measured from `tx`. If its step appeals on failure and it failed in an appealable
 * way, file the appeal and mark it pending again: true = now waiting on the appeal. A refused
 * appeal is recorded (`appeal.error`) and the failure stands.
 */
export async function maybeAppeal(
  deps: Pick<ExecutorDeps, "nowSec" | "repo">,
  client: ChainClient,
  job: Pick<JobRow, "steps" | "assertions">,
  runId: string,
  sr: StepRunRow,
  tx: ChainTx
): Promise<boolean> {
  if (sr.kind !== "write" || sr.appeal || !sr.txHash || !appealsOnFailure(job, sr.stepId)) return false;
  if (sr.status !== "UNDETERMINED" && sr.status !== "TIMEOUT") return false;
  const chain = String(tx.statusName ?? tx.status ?? "");
  const first = stepOutcome(sr, job.assertions);
  const at = deps.nowSec();
  if (!APPEAL_ON.has(chain)) {
    sr.firstOutcome = first;
    sr.appeal = { at, status: chain, error: chain === "FINALIZED" ? "already finalized: too late to appeal" : `not appealable in status ${chain}` };
    return false;
  }
  // One appeal per step run, whoever sees the failure first (reconcile and the watch overlap):
  // the claim is atomic and taken BEFORE the bond is sent.
  if (!(await deps.repo.claimAppeal(runId, sr.idx, at))) return false;
  try {
    if (!client.getMinAppealBond || !client.appealTransaction) throw new Error("appeals are not supported on this network");
    const bond = await client.getMinAppealBond({ txId: sr.txHash as `0x${string}` });
    await client.appealTransaction({ txId: sr.txHash as `0x${string}`, value: bond });
    sr.firstOutcome = first;
    sr.appeal = { at, rounds: Number(tx.numOfRounds ?? 0), status: chain, bondWei: bond.toString() };
    Object.assign(sr, { status: "PENDING", resolvedAt: null });
    delete sr.error;
    return true;
  } catch (e) {
    sr.firstOutcome = first;
    sr.appeal = { at, status: chain, error: errMsg(e) };
    return false;
  }
}

/**
 * The every-minute appeal watch for jobs (/api/cron/appeals): an appeal can only be filed between
 * a decision and its finalization, about a minute on Bradbury, which the 10-minute reconcile
 * misses. Reads the pending writes of steps with `appealOnFailure` submitted in the last
 * `windowSec`, and files the appeal the moment one fails. Never advances a run (reconcile does).
 * The Heartbeat appeals through its own runner, not here.
 */
export async function watchJobAppeals(
  deps: ExecutorDeps,
  o: { windowSec?: number; limit?: number } = {}
): Promise<{ watched: number; appealed: number }> {
  const windowSec = o.windowSec ?? 30 * 60;
  const runs = await deps.repo.runningRuns(o.limit ?? 200);
  const jobs = new Map<string, JobRow | null>();
  let watched = 0;
  let appealed = 0;
  for (const run of runs) {
    if (run.group === MANUAL_GROUP) continue;
    const cands = run.steps.filter(
      (sr) => sr.status === "PENDING" && sr.kind === "write" && !sr.appeal && sr.txHash && deps.nowSec() - (sr.submittedAt ?? 0) <= windowSec
    );
    if (cands.length === 0) continue;
    if (!jobs.has(run.jobId)) jobs.set(run.jobId, await deps.repo.getJob(run.jobId));
    const job = jobs.get(run.jobId);
    if (!job || (job.system && job.preset === HEARTBEAT)) continue;
    const client = deps.clientFor(job.network);
    for (const sr of cands.filter((x) => appealsOnFailure(job, x.stepId))) {
      watched++;
      let tx: ChainTx;
      try {
        tx = await client.getTransaction({ hash: sr.txHash as `0x${string}` });
      } catch {
        continue;
      }
      const probe: StepRunRow = { ...sr };
      if (!measure(probe, tx, BigInt(0))) continue;
      if (await maybeAppeal(deps, client, job, run.id, probe, tx)) {
        // Keep the pending row as it was, plus the appeal: reconcile measures the final round.
        await saveStep(deps, job, run.id, { ...sr, firstOutcome: probe.firstOutcome, appeal: probe.appeal });
        appealed++;
      } else if (probe.appeal) {
        // Refused or too late: record why; reconcile settles the failure.
        await saveStep(deps, job, run.id, { ...sr, firstOutcome: probe.firstOutcome, appeal: probe.appeal });
      }
    }
  }
  return { watched, appealed };
}

// ---------------------------------------------------------------------------
// Manual runs ("Run now", lib/jobs/manual.ts): finished without alerts, since a
// visitor's run must never send the owner email nor be charged to the pool.

export const MANUAL_ABANDON_SEC = 30 * 60;

export async function finishManual(deps: Pick<ExecutorDeps, "repo">, job: JobRow, run: RunRow, error: string | null = null) {
  const pass = error ? false : runPass(run.steps, job.assertions, true);
  await deps.repo.updateRun(run.id, { state: "DONE", pass, error, meta: { ...run.meta, expect: undefined } });
}

/** Finish a manual run whose steps are all done, or whose runner walked away. */
export async function abandonManual(deps: Pick<ExecutorDeps, "repo" | "nowSec">, job: JobRow, run: RunRow): Promise<boolean> {
  const total = Number(run.meta.total ?? 0);
  if (total > 0 && run.cursor >= total) {
    await finishManual(deps, job, run);
    return true;
  }
  if (deps.nowSec() - run.scheduledFor <= MANUAL_ABANDON_SEC) return false;
  const next = (run.meta.expect as { stepId?: string } | undefined)?.stepId;
  await finishManual(deps, job, run, `manual run abandoned: nobody signed${next ? ` step "${next}"` : " the next step"}`);
  return true;
}

// ---------------------------------------------------------------------------
// Bradbury Heartbeat, our public example job.

// A tick's records as the job's checks: one step per probe id (lib/heartbeat/groups.ts).
const HB_STEP: Record<string, string> = { deploy: "canary", write: "bump", fetch: "status", appeal: "appeal" };
const hbStepId = (p: { kind: string; qid?: string }) => (p.kind === "llm" && p.qid ? p.qid : (HB_STEP[p.kind] ?? p.kind));

/** The Heartbeat job's steps: what one tick does, one step per check (the probes rotate, 2 a tick). */
export function heartbeatSteps(contract: string): Step[] {
  return [
    { id: "canary", kind: "deploy", preset: "canary", args: ["{{slot}}"] },
    { id: "bump", kind: "write", contract, method: "bump", args: ["{{slot}}"], appealOnFailure: true },
    { id: "status", kind: "write", contract, method: "probe_status", args: ["{{slot}}"], appealOnFailure: true },
    ...POOL.map((p): Step => ({ id: p.id, kind: "write", contract, method: "probe", args: ["{{slot}}", p.id], appealOnFailure: true })),
  ];
}

async function dispatchHeartbeat(deps: ExecutorDeps, job: JobRow, group: Group, slot: number) {
  const run = await deps.repo.createRun({ id: newId(), jobId: job.id, group: group.key, scheduledFor: slot, state: "RUNNING", cursor: group.steps.length });
  if (!run) return;
  if (!deps.heartbeatTick) {
    await deps.repo.updateRun(run.id, { state: "DONE", pass: false, error: "heartbeat runner not wired" });
    await runDecided(deps, job, run.id);
    return;
  }
  if (!isHeartbeatNet(job.network)) {
    await deps.repo.updateRun(run.id, { state: "DONE", pass: false, error: `no Heartbeat on ${job.network}` });
    await runDecided(deps, job, run.id);
    return;
  }
  try {
    const out = await deps.heartbeatTick(job.network);
    if ("skipped" in out) {
      await deps.repo.updateRun(run.id, { state: "SKIPPED", error: out.skipped });
      return;
    }
    const { tick, probes } = out;
    let idx = 0;
    for (const p of probes) {
      const failed = p.status === "SUBMIT_FAILED" || !p.txHash;
      await saveStep(deps, job, run.id, {
        idx: idx++,
        stepId: hbStepId(p),
        kind: "probe",
        status: failed ? "SUBMIT_FAILED" : "PENDING",
        txHash: p.txHash,
        submittedAt: deps.nowSec(),
        resolvedAt: failed ? deps.nowSec() : null,
        result: { tick, ...(p.qid ? { qid: p.qid } : {}) },
        ...(p.error ? { error: p.error } : {}),
      });
    }
    if (probes.every((p) => p.status === "SUBMIT_FAILED" || !p.txHash)) {
      await deps.repo.updateRun(run.id, { state: "DONE", pass: false, error: "every probe failed to submit" });
      await runDecided(deps, job, run.id);
    }
  } catch (e) {
    await deps.repo.updateRun(run.id, { state: "DONE", pass: false, error: errMsg(e) });
    await runDecided(deps, job, run.id);
  }
}

export async function ensureHeartbeatJob(
  repo: Repo,
  owner: string | null,
  contract: string | null,
  nowSec: number,
  net: HeartbeatNet = "bradbury"
): Promise<JobRow | null> {
  if (!owner || !contract) return null;
  const found = await repo.findSystemJob(net, HEARTBEAT);
  if (found) {
    // The contract comes from env (HEARTBEAT_CONTRACT). After a redeploy, e.g.
    // on a new consensus deployment, the stored steps follow it, so the public
    // job page never shows a retired address. The runs themselves always used env.
    // The steps and check groups follow the code too (one step per probe since 017).
    const steps = heartbeatSteps(contract);
    // Addresses compare without case (env may carry either).
    const norm = (x: Step[]) => JSON.stringify(x.map((st) => ("contract" in st ? { ...st, contract: st.contract.toLowerCase() } : st)));
    const same = norm(found.steps) === norm(steps) && JSON.stringify(found.checkGroups) === JSON.stringify(HEARTBEAT_GROUPS);
    if (same) return found;
    return (await repo.updateJob(found.id, { steps, checkGroups: HEARTBEAT_GROUPS })) ?? found;
  }
  const schedule = { everyMinutes: 60 };
  const id = newId();
  // Hourly at the network's own minute (networks.ts): Bradbury at :00, Clarke at :30.
  const off = HEARTBEAT_OFFSET_SEC[net];
  const first = initialSchedule(toSpec("job", schedule), nowSec - off, 3600);
  return repo.createJob({
    id,
    owner: owner.toLowerCase(),
    name: `${HEARTBEAT_LABEL[net]} Heartbeat`,
    network: net,
    preset: HEARTBEAT,
    schedule,
    steps: heartbeatSteps(contract),
    assertions: [],
    checkGroups: HEARTBEAT_GROUPS,
    state: "active",
    system: true,
    public: true,
    poolId: poolIdFor(id),
    schedules: [{ ...first, anchorAt: first.anchorAt + off, nextDueAt: first.nextDueAt + off }],
  });
}

/**
 * The Foundation's Testnet Chain Heartbeat: an ordinary job from the public "chain-heartbeat"
 * template (lib/jobs/presets.ts), owned by the Bradbury scheduler wallet and shown in public.
 * Created once; runs through the generic executor like anyone's copy of it.
 */
export async function ensureChainHeartbeatJob(repo: Repo, owner: string | null, nowSec: number): Promise<JobRow | null> {
  if (!owner) return null;
  const found = await repo.findSystemJob("bradbury", CHAIN_HEARTBEAT_PRESET);
  if (found) return found;
  const schedule = { everyMinutes: 5 };
  const id = newId();
  return repo.createJob({
    id,
    owner: owner.toLowerCase(),
    name: "Testnet Chain Heartbeat",
    network: "bradbury",
    preset: CHAIN_HEARTBEAT_PRESET,
    schedule,
    ...chainHeartbeatSteps(),
    state: "active",
    system: true,
    public: true,
    poolId: poolIdFor(id),
    schedules: [initialSchedule(toSpec("job", schedule), nowSec, 300)],
  });
}

// ---------------------------------------------------------------------------

/** A run as the API shows it. Given its job, each check group's roll-up too (scoring.ts). */
export function toPublicRun(r: RunRow, job?: Pick<JobRow, "steps" | "checkGroups" | "assertions"> | null): Run {
  const sorted = r.steps.slice().sort((a, b) => a.idx - b.idx);
  const steps: StepRun[] = sorted.map((s) => ({
    stepId: s.stepId,
    status: s.status,
    ...(s.txHash ? { txHash: s.txHash } : {}),
    ...(s.result !== undefined ? { result: s.result } : {}),
    ...(s.timeToAcceptedMs !== undefined ? { timeToAcceptedMs: s.timeToAcceptedMs } : {}),
    ...(s.gasWei ? { gasGen: formatEther(BigInt(s.gasWei)) } : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(s.status !== "PENDING" ? { outcome: s.outcome ?? stepOutcome(s, job?.assertions ?? []) } : {}),
    ...(s.firstOutcome ? { firstOutcome: s.firstOutcome } : {}),
    ...(s.appeal && s.appeal.status !== "claimed"
      ? { appealed: { at: new Date(s.appeal.at * 1000).toISOString(), ...(s.appeal.error ? { error: s.appeal.error } : {}) } }
      : {}),
  }));
  const skippedOnly = r.state === "SKIPPED" && steps.length === 0;
  if (skippedOnly && r.error) {
    // A slot the gate refused: one ERROR line so the history shows why.
    steps.push({ stepId: r.group, status: "ERROR", error: `skipped: ${r.error}` });
  }
  return {
    id: r.id, jobId: r.jobId, startedAt: new Date(r.startedAt * 1000).toISOString(), steps, pass: r.pass,
    ...(r.state === "SKIPPED" ? { skipped: r.error ?? "skipped", ...(r.meta?.unfunded === true ? { unfunded: true } : {}) } : {}),
    ...(r.group === MANUAL_GROUP && typeof r.meta?.runner === "string" ? { manual: { by: r.meta.runner } } : {}),
    ...(job && !skippedOnly && sorted.length
      ? { groups: runGroups(checkGroupsOf(job), sorted.map((s) => ({ stepId: s.stepId, outcome: s.status === "PENDING" ? "pending" : (s.outcome ?? stepOutcome(s, job.assertions)) }))) }
      : {}),
  };
}
