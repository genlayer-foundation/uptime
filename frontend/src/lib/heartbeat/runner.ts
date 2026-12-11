// Three phases, none of which waits on consensus:
//   tick       submit this hour's probes and return
//   reconcile  read back every pending tx; copy the decided ones' ON-CHAIN
//              grades; keep canary deploys pending until FINALIZED so both of
//              their times are recorded. Newest first, within a 25 s budget
//              (8 s per read); records an hour past their 6h timeout are
//              settled UNRESOLVED without a read (runReconcile)
//   appeals    the same pass, on the appeal-due probes only, every few seconds
//              (runAppealWatch, /api/cron/appeals every minute). An appeal is
//              only possible between a decision and its finalization, a window
//              of about a minute on Bradbury: the 10-minute reconcile always
//              arrived after it. Whoever sees the decision first appeals; an
//              atomic claim in the store keeps it to one appeal per probe.
// Latency comes from the chain's own timestamps, so how often reconcile runs
// only bounds freshness. The one exception is time to FINALIZED: the chain
// exposes no finalization timestamp, so it is measured when reconcile first
// sees FINALIZED (resolution = the reconcile cadence, 10 min).
//
// Every tick: canary deploy, bump(tick), probe_status(tick) (F0), and 2 of
// the 9 rotating probes (probes.ts rotation). Every 5th tick the first
// rotating probe is appealed once decided, whatever its status (the benchmark
// appeal). And every probe but the deploy that ends with no majority or a
// timeout is appealed once (appeal on failure, `appealOnFailure`): its first
// try still counts for the score, the appeal shows whether the network
// recovers (lib/jobs/scoring.ts, lib/heartbeat/groups.ts).
//
// A submit that fails BEFORE anything reached the chain is retried once: the
// signer's pending nonce is read before and after, and only an unchanged nonce
// (nothing was broadcast) allows the retry, never a gas-spike skip, and never
// past RETRY_BUDGET_MS into the tick. A consensus failure is never retried.

import {
  getContractAddress,
  getReadClient,
  getWriteClient,
  heartbeatNetwork,
} from "@/lib/genlayer/client";
import { createPublicClient, http } from "viem";
import { relayerAddress } from "@/lib/jobs/chain";
import type { TransactionHash } from "genlayer-js/types";
import { CANARY_SOURCE } from "./canary";
import type { HeartbeatNet } from "./networks";
import { appealDue, rotation } from "./probes";
import { GAS_SPIKE_PREFIX } from "@/lib/genlayer/fees";
import { storeFor } from "./store";
import { consensusOutcome, settledStatus } from "@/lib/jobs/spec";
import type { AppealOutcome, Grade, ProbeRecord, VoteCounts } from "./types";

export const TIMEOUT_SEC = 6 * 3600;

// Decided: a round is over. ACCEPTED is where time to decision is measured;
// FINALIZED comes after the appeal window.
const DECIDED = new Set([
  "ACCEPTED",
  "FINALIZED",
  "READY_TO_FINALIZE",
  "UNDETERMINED",
  "LEADER_TIMEOUT",
  "VALIDATORS_TIMEOUT",
  "CANCELED",
]);
const OK = new Set(["ACCEPTED", "FINALIZED", "READY_TO_FINALIZE"]);
// The STORED status, before finalization: afterwards there is no active
// decision left to appeal.
const APPEALABLE = new Set(["ACCEPTED", "UNDETERMINED"]);
// Appeal on failure: the stored statuses a failed probe is appealed in (not yet finalized).
const APPEAL_ON_FAILURE = new Set(["UNDETERMINED", "LEADER_TIMEOUT", "VALIDATORS_TIMEOUT"]);
/** The Heartbeat appeals its failed probes (the jobs' `appealOnFailure`, executor.ts heartbeatSteps). */
export const HEARTBEAT_APPEAL_ON_FAILURE = true;
/** A failed submit is retried only this early in the tick (the dispatch route has 60 s). */
export const RETRY_BUDGET_MS = 25_000;
/** The appeal watch follows a fresh probe this long for a failure to appeal. */
export const FAILURE_WATCH_SEC = 30 * 60;

// The slice of genlayer-js the runner uses (fakeable in tests).
export interface RunnerTx {
  statusName?: string;
  status?: string | number;
  createdTimestamp?: string | number | bigint;
  lastVoteTimestamp?: string | number | bigint;
  numOfRounds?: string | number | bigint;
  recipient?: string;
  to_address?: string;
  txDataDecoded?: { contractAddress?: string };
  lastRound?: { validatorVotesName?: string[] };
  // What consensus decided: a FINALIZED tx can still be NO_MAJORITY.
  resultName?: string;
  lifecycle?: { state?: string; outcome?: string };
}

export interface RunnerClient {
  deployContract(a: { code: string; args: unknown[] }): Promise<`0x${string}`>;
  writeContract(a: { address: `0x${string}`; functionName: string; args: unknown[]; value: bigint }): Promise<`0x${string}`>;
  readContract(a: { address: `0x${string}`; functionName: string; args: unknown[] }): Promise<unknown>;
  getTransaction(a: { hash: TransactionHash }): Promise<RunnerTx>;
  getMinAppealBond(a: { txId: `0x${string}` }): Promise<bigint>;
  appealTransaction(a: { txId: `0x${string}`; value: bigint }): Promise<unknown>;
}

export interface RunnerStore {
  nextTick(): Promise<number>;
  addPending(rec: ProbeRecord): Promise<void>;
  // Add a pending record only if no record has its id yet. True = it is ours.
  claim(rec: ProbeRecord): Promise<boolean>;
  getPending(): Promise<ProbeRecord[]>;
  resolve(rec: ProbeRecord): Promise<void>;
}

export interface RunnerDeps {
  contract: `0x${string}`;
  client: () => RunnerClient; // signs: the tick's txs and appeals
  reader: () => RunnerClient; // view calls only
  store: RunnerStore;
  now: () => number;
  /** Appeal probes that fail (no majority, timeouts) once. */
  appealOnFailure?: boolean;
  /** The signer's pending nonce: a failed submit is retried only if it did not move. Absent = no retry. */
  nonce?: () => Promise<number>;
  nowMs?: () => number;
}

/** The production wiring for one network's Heartbeat (Bradbury unless told otherwise). */
export function defaultDeps(net: HeartbeatNet = "bradbury"): RunnerDeps {
  const contract = getContractAddress(net);
  if (!contract) throw new Error(net === "bradbury" ? "HEARTBEAT_CONTRACT not configured" : `no Heartbeat contract for ${net}`);
  return {
    contract,
    client: () => getWriteClient(net) as unknown as RunnerClient,
    reader: () => getReadClient(net) as unknown as RunnerClient,
    store: storeFor(net),
    now: () => Math.floor(Date.now() / 1000),
    appealOnFailure: HEARTBEAT_APPEAL_ON_FAILURE,
    nonce: signerNonce(net),
  };
}

/** The Heartbeat signer's pending nonce on the chain RPC, or undefined (no key: no retry). */
function signerNonce(net: HeartbeatNet): (() => Promise<number>) | undefined {
  const address = relayerAddress(net);
  if (!address) return undefined;
  const rpc = heartbeatNetwork(net).deployment.chainRpc;
  const client = createPublicClient({ transport: http(rpc, { timeout: 5_000 }) });
  return () => client.getTransactionCount({ address: address as `0x${string}`, blockTag: "pending" });
}

function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 300);
}

function field(obj: unknown, key: string): unknown {
  if (obj instanceof Map) return obj.get(key);
  return (obj as Record<string, unknown> | null)?.[key];
}

// The five records one tick submits, in submission order.
export function tickPlan(tick: number, submittedAt: number): ProbeRecord[] {
  const base = { tick, submittedAt };
  return [
    { ...base, id: `${tick}:deploy:`, kind: "deploy", type: "deploy" },
    { ...base, id: `${tick}:write:`, kind: "write", type: "write" },
    { ...base, id: `${tick}:fetch:f0-status`, kind: "fetch", type: "web", qid: "f0-status" },
    ...rotation(tick).map(
      (p, i): ProbeRecord => ({
        ...base,
        id: `${tick}:llm:${p.id}`,
        kind: "llm",
        type: p.type,
        qid: p.id,
        ...(appealDue(tick, i) ? { appealDue: true } : {}),
      })
    ),
  ];
}

function send(client: RunnerClient, contract: `0x${string}`, rec: ProbeRecord): Promise<`0x${string}`> {
  const tick = BigInt(rec.tick);
  switch (rec.kind) {
    case "deploy":
      return client.deployContract({ code: CANARY_SOURCE, args: [tick] });
    case "write":
      return client.writeContract({ address: contract, functionName: "bump", args: [tick], value: 0n });
    case "fetch":
      return client.writeContract({ address: contract, functionName: "probe_status", args: [tick], value: 0n });
    default:
      return client.writeContract({ address: contract, functionName: "probe", args: [tick, rec.qid!], value: 0n });
  }
}

export async function runTick(deps: RunnerDeps = defaultDeps()): Promise<ProbeRecord[]> {
  const client = deps.client();
  const nowMs = deps.nowMs ?? Date.now;
  const t0 = nowMs();
  const tick = await deps.store.nextTick();
  const out = tickPlan(tick, deps.now());
  const nonce = async () => (deps.nonce ? deps.nonce().catch(() => null) : null);
  for (const rec of out) {
    const before = await nonce();
    try {
      rec.txHash = await send(client, deps.contract, rec);
      await deps.store.addPending(rec);
      continue;
    } catch (e) {
      // Uptime-side, never the network's: retry once, only if provably nothing was broadcast.
      const msg = errMsg(e);
      const retry = before !== null && !msg.includes(GAS_SPIKE_PREFIX) && nowMs() - t0 < RETRY_BUDGET_MS && (await nonce()) === before;
      if (retry) {
        try {
          rec.txHash = await send(client, deps.contract, rec);
          rec.retried = true;
          await deps.store.addPending(rec);
          continue;
        } catch (e2) {
          Object.assign(rec, { status: "SUBMIT_FAILED", error: `${errMsg(e2)} (retried once; first: ${msg})`.slice(0, 300), resolvedAt: deps.now(), retried: true });
          await deps.store.resolve(rec);
          continue;
        }
      }
      // A submit that never reached the chain is itself a measurement (Uptime's side).
      Object.assign(rec, { status: "SUBMIT_FAILED", error: msg, resolvedAt: deps.now() });
      await deps.store.resolve(rec);
    }
  }
  return out;
}

const AGREE_VOTES = new Set(["AGREE", "FINISHED_WITH_RETURN", "FINISHED_WITH_ERROR"]);
const DISAGREE_VOTES = new Set(["DISAGREE", "NONDET_DISAGREE", "DETERMINISTIC_VIOLATION"]);

function votes(tx: RunnerTx): VoteCounts | undefined {
  const names = tx.lastRound?.validatorVotesName;
  if (!names?.length) return undefined;
  const v: VoteCounts = { agree: 0, disagree: 0, timeout: 0, other: 0 };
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

// The status exactly as the chain stores it.
function storedStatus(tx: RunnerTx | undefined): string {
  return String(tx?.statusName ?? tx?.status ?? "");
}

// The status that counts: FINALIZED alone says nothing about agreement, so a
// tx finalized with no majority is UNDETERMINED (lib/jobs/spec.ts), exactly as
// if reconcile had read it before it finalized.
function statusOf(tx: RunnerTx | undefined): string {
  return tx ? settledStatus(storedStatus(tx), consensusOutcome(tx)) : "";
}

function measure(rec: ProbeRecord, tx: RunnerTx): void {
  rec.status = statusOf(tx);
  const created = Number(tx.createdTimestamp ?? 0);
  const lastVote = Number(tx.lastVoteTimestamp ?? 0);
  if (created > 0 && lastVote >= created) rec.latencySec = lastVote - created;
  rec.rounds = Number(tx.numOfRounds ?? 0) || undefined;
  rec.votes = votes(tx);
}

function deployedAddress(tx: RunnerTx): `0x${string}` | null {
  const a = tx.txDataDecoded?.contractAddress ?? tx.recipient ?? tx.to_address;
  return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) ? (a as `0x${string}`) : null;
}

const GRADES = new Set<string>(["correct", "wrong", "injected"]);

// The contract's own record of a probe: answer, on-chain grade, agreed error.
async function readProbe(deps: RunnerDeps, rec: ProbeRecord): Promise<void> {
  const p = await deps.reader().readContract({
    address: deps.contract,
    functionName: "get_probe",
    args: [`${rec.tick}:${rec.qid}`],
  });
  const answer = field(p, "answer");
  if (answer === undefined) return; // nothing stored: the tx's state was not applied
  rec.answer = String(answer);
  const grade = String(field(p, "grade") ?? "");
  const error = String(field(p, "error") ?? "");
  if (GRADES.has(grade)) rec.grade = grade as Grade;
  else delete rec.grade;
  if (error) rec.error = error;
}

// WRITE: bump(tick) landed if the contract's last tick is ours, or a later
// bump has landed since and the per-tick index shows ours.
async function gradeWrite(deps: RunnerDeps, rec: ProbeRecord): Promise<void> {
  const r = deps.reader();
  const last = Number(await r.readContract({ address: deps.contract, functionName: "get_last_tick", args: [] }));
  rec.answer = String(last);
  if (last === rec.tick) rec.grade = "correct";
  else if (last > rec.tick) {
    const n = Number(await r.readContract({ address: deps.contract, functionName: "get_bump", args: [BigInt(rec.tick)] }));
    rec.grade = n > 0 ? "correct" : "wrong";
  } else rec.grade = "wrong";
}

// DEPLOY: the canary must hold the tick it was deployed with.
async function gradeDeploy(deps: RunnerDeps, rec: ProbeRecord, tx: RunnerTx): Promise<void> {
  const address = deployedAddress(tx);
  if (!address) {
    rec.error = "canary address not found in the deploy tx";
    return;
  }
  rec.address = address;
  const t = Number(await deps.reader().readContract({ address, functionName: "get_tick", args: [] }));
  rec.answer = String(t);
  rec.grade = t === rec.tick ? "correct" : "wrong";
}

async function grade(deps: RunnerDeps, rec: ProbeRecord, tx: RunnerTx): Promise<void> {
  const ok = OK.has(rec.status ?? "");
  try {
    if (rec.kind === "deploy") {
      if (ok) await gradeDeploy(deps, rec, tx);
    } else if (rec.kind === "write") {
      if (ok) await gradeWrite(deps, rec);
    } else if (ok || rec.status === "UNDETERMINED") {
      await readProbe(deps, rec);
    }
  } catch (e) {
    rec.error = errMsg(e);
  }
}

async function appeal(deps: RunnerDeps, client: RunnerClient, rec: ProbeRecord, reason: "benchmark" | "failure" = "benchmark"): Promise<void> {
  const ap: ProbeRecord = {
    id: `${rec.tick}:appeal:${rec.qid ?? rec.kind}`,
    tick: rec.tick,
    kind: "appeal",
    type: rec.type,
    ...(rec.qid ? { qid: rec.qid } : {}),
    txHash: rec.txHash,
    appealOf: rec.id,
    appealReason: reason,
    statusBefore: rec.status,
    ...(rec.answer !== undefined ? { answerBefore: rec.answer } : {}),
    ...(rec.grade ? { gradeBefore: rec.grade } : {}),
    rounds: rec.rounds,
    submittedAt: deps.now(),
  };
  // One appeal per probe, whoever gets here first (reconcile and the appeal
  // watch overlap on purpose): the claim is atomic, and it is taken BEFORE the
  // appeal is sent, so a crash in between leaves a pending appeal record that
  // reconcile settles as "withdrawn", never a second bond.
  if (!(await deps.store.claim(ap))) return;
  try {
    const bond = await client.getMinAppealBond({ txId: rec.txHash! });
    await client.appealTransaction({ txId: rec.txHash!, value: bond });
  } catch (e) {
    Object.assign(ap, { status: "SUBMIT_FAILED", error: errMsg(e), resolvedAt: deps.now() });
    await deps.store.resolve(ap);
  }
}

// Upheld: the new round kept the status class, the answer and the grade.
export function appealOutcome(ap: ProbeRecord): AppealOutcome {
  if (OK.has(ap.statusBefore ?? "") !== OK.has(ap.status ?? "")) return "overturned";
  if (ap.answer !== ap.answerBefore || ap.grade !== ap.gradeBefore) return "overturned";
  return "upheld";
}

// A record still pending this long after its 6h timeout was not looked up when
// it expired (a healthy reconcile runs every 10 min), so it is settled from the
// database alone: our side, never a network TIMEOUT.
export const STALE_SEC = TIMEOUT_SEC + 3600;
// Settled without a lookup, or the tx could not be read at all by its timeout:
// the tx may well have been decided, we never saw it (reconcile backlog, or a
// tx of a previous deployment the current node does not know).
export const UNRESOLVED = "UNRESOLVED";

export interface ReconcileOptions {
  budgetMs?: number; // no new lookup starts after this (default 25 s: the route's maxDuration is 60 s)
  callTimeoutMs?: number; // per chain read (default 8 s)
  nowMs?: () => number;
}

// The reads get a timeout; the sends do not (giving up on a send does not
// unsend it).
function withReadTimeouts(c: RunnerClient, ms: number): RunnerClient {
  const timed = <T>(what: string, p: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const t = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    });
    return Promise.race([p, t]).finally(() => clearTimeout(timer));
  };
  return {
    deployContract: (a) => c.deployContract(a),
    writeContract: (a) => c.writeContract(a),
    appealTransaction: (a) => c.appealTransaction(a),
    getTransaction: (a) => timed("getTransaction", c.getTransaction(a)),
    readContract: (a) => timed(`readContract ${a.functionName}`, c.readContract(a)),
    getMinAppealBond: (a) => timed("getMinAppealBond", c.getMinAppealBond(a)),
  };
}

// Settle a stale record without a chain read (see STALE_SEC).
function settleStale(rec: ProbeRecord): void {
  if (rec.kind === "deploy" && rec.acceptedAt !== undefined) {
    rec.error = "not finalized after 6h"; // its decision was measured: keep it
    return;
  }
  rec.status = UNRESOLVED;
  rec.error = rec.error ?? "not read back within 6h";
}

export async function runReconcile(
  deps: RunnerDeps = defaultDeps(),
  only: (rec: ProbeRecord) => boolean = () => true,
  o: ReconcileOptions = {}
): Promise<{ resolved: number; pending: number; stale: number; deferred: number }> {
  const nowMs = o.nowMs ?? Date.now;
  const t0 = nowMs();
  const budgetMs = o.budgetMs ?? 25_000;
  const callMs = o.callTimeoutMs ?? 8_000;
  const client = withReadTimeouts(deps.client(), callMs);
  const timedDeps: RunnerDeps = { ...deps, reader: () => withReadTimeouts(deps.reader(), callMs) };
  const all = (await deps.store.getPending()).filter(only);
  let resolved = 0;
  const done = async (rec: ProbeRecord) => {
    rec.resolvedAt = deps.now();
    await deps.store.resolve(rec);
    resolved++;
  };

  // 1. Stale records: one database write each, no chain read, three at a time
  // (the pool is small and shared with the jobs reconcile).
  const stale = all.filter((r) => deps.now() - r.submittedAt > STALE_SEC);
  for (let i = 0; i < stale.length && nowMs() - t0 <= budgetMs; i += 3) {
    await Promise.all(
      stale.slice(i, i + 3).map((rec) => {
        settleStale(rec);
        return done(rec);
      })
    );
  }

  // 2. The rest, newest first, so fresh results never wait behind old ones;
  // whatever the budget leaves is read on the next run.
  const pending = all.filter((r) => deps.now() - r.submittedAt <= STALE_SEC).sort((a, b) => b.submittedAt - a.submittedAt);
  let deferred = 0;
  for (const rec of pending) {
    if (nowMs() - t0 > budgetMs) {
      deferred++;
      continue;
    }
    let tx: RunnerTx | undefined;
    try {
      tx = await client.getTransaction({ hash: rec.txHash! as TransactionHash });
    } catch (e) {
      rec.error = errMsg(e);
    }
    const status = statusOf(tx);
    const finalized = storedStatus(tx) === "FINALIZED";
    const expired = deps.now() - rec.submittedAt > TIMEOUT_SEC;

    if (rec.kind === "appeal") {
      // Settled once the tx is decided again with more rounds than before.
      const before = rec.rounds ?? 0;
      if (tx && DECIDED.has(status) && Number(tx.numOfRounds ?? 0) > before) {
        measure(rec, tx);
        await grade(timedDeps, rec, tx);
        rec.outcome = appealOutcome(rec);
        await done(rec);
      } else if (finalized || (expired && tx)) {
        rec.status = status || "TIMEOUT";
        rec.outcome = "withdrawn";
        if (!finalized) rec.error = rec.error ?? "no appeal round decided after 6h";
        await done(rec);
      } else if (expired) {
        rec.status = UNRESOLVED; // unreadable: no outcome to claim
        await done(rec);
      }
      continue;
    }

    if (!tx || !DECIDED.has(status)) {
      if (expired) {
        if (rec.kind === "deploy" && rec.acceptedAt !== undefined) rec.error = "not finalized after 6h";
        // Read and still undecided: the network's timeout. Unreadable: ours.
        else if (tx) Object.assign(rec, { status: status || "TIMEOUT", error: rec.error ?? "no decision after 6h" });
        else rec.status = UNRESOLVED;
        await done(rec);
      }
      continue;
    }

    if (rec.kind === "deploy") {
      // Time to decision at the first decided read; then wait for FINALIZED.
      if (rec.acceptedAt === undefined) {
        measure(rec, tx);
        rec.acceptedAt = deps.now();
        await grade(timedDeps, rec, tx);
      }
      if (finalized) {
        rec.status = status; // FINALIZED, or what it finalized as (UNDETERMINED: no majority)
        const created = Number(tx.createdTimestamp ?? 0) || rec.submittedAt;
        rec.finalizedSec = Math.max(0, deps.now() - created);
        await done(rec);
      } else if (OK.has(status) && !expired) {
        await deps.store.addPending(rec); // keeps the ACCEPTED measurement
      } else {
        // UNDETERMINED, timeouts, CANCELED: nothing to wait for.
        if (OK.has(status)) rec.error = "not finalized after 6h";
        await done(rec);
      }
      continue;
    }

    measure(rec, tx);
    await grade(timedDeps, rec, tx);
    await done(rec);

    if (rec.appealDue && APPEALABLE.has(storedStatus(tx))) await appeal(deps, client, rec);
    else if (deps.appealOnFailure && APPEAL_ON_FAILURE.has(storedStatus(tx))) await appeal(deps, client, rec, "failure");
  }

  return { resolved, pending: all.length - resolved, stale: stale.length, deferred };
}

const isAppealDue = (rec: ProbeRecord) => rec.appealDue === true && rec.kind !== "appeal";

/** What the appeal watch follows: the benchmark appeal's probe, and (appeal on failure) every fresh probe. */
export function watched(deps: Pick<RunnerDeps, "appealOnFailure" | "now">): (rec: ProbeRecord) => boolean {
  return (rec) =>
    isAppealDue(rec) ||
    (deps.appealOnFailure === true && rec.kind !== "appeal" && rec.kind !== "deploy" && deps.now() - rec.submittedAt <= FAILURE_WATCH_SEC);
}

export interface AppealWatchOptions {
  budgetMs?: number; // how long one call keeps polling
  everyMs?: number; // pause between polls
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
}

// Poll the appeal-due probes until each is decided (and appealed) or the budget
// runs out. Returns at once when no probe is waiting for an appeal, which is
// 4 hours out of 5. /api/cron/appeals calls it every minute with a budget
// longer than a minute, so calls overlap and a waiting probe is read every few
// seconds from submission to decision, however long consensus takes.
export async function runAppealWatch(
  deps: RunnerDeps = defaultDeps(),
  o: AppealWatchOptions = {}
): Promise<{ polls: number; resolved: number; waiting: number }> {
  const budgetMs = o.budgetMs ?? 100_000;
  const everyMs = o.everyMs ?? 5_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const nowMs = o.nowMs ?? Date.now;
  const t0 = nowMs();
  let polls = 0;
  let resolved = 0;
  for (;;) {
    const r = await runReconcile(deps, watched(deps), { nowMs });
    resolved += r.resolved;
    if (r.resolved + r.pending > 0) polls++;
    if (r.pending === 0) return { polls, resolved, waiting: 0 };
    if (nowMs() - t0 + everyMs > budgetMs) return { polls, resolved, waiting: r.pending };
    await sleep(everyMs);
  }
}
