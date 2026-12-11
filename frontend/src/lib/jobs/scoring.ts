// Check groups: how a job's results are scored. Pure and client-safe; the executor, the repo, the
// API, the jobs UI and the Heartbeat dashboard all share it.
//
// Every step of a run is one CHECK, and each check ends one of four ways:
//   ok       the network did it: decided, accepted, no error, its assertions hold
//   fail     the network did not: no majority, a timeout, a contract error, a failed assertion
//   ours     Uptime failed: never sent, never read back, an RPC error on a read. Left out of
//            every score (it says nothing about the network) and shown apart as "Uptime-side"
//   pending  not decided yet
// A step with `appealOnFailure` keeps both its FIRST try and its result after the appeal.
//
// Checks are scored in groups (CheckGroup: a name, its steps, an optional target %). Per group
// and per UTC day, on first tries:
//   green  >= target          amber  below target
//   red    under 50%, or nothing succeeded while checks ran
//   tracked  the group has no target: its rate is shown, never a colour of its own
//   none   no network outcome that day
// The job's headline status is the worst of its headline groups (`headline`, default true).
// A job without groups has one: "All checks", every step, target 100%.

import { checkAssertion } from "./spec";
import type { Assertion, CheckGroup, CheckOutcome, StepRun } from "./types";

export const ALL_GROUP_ID = "all";

/** The job's groups, or the default one: every step, target 100%, headline. */
export function checkGroupsOf(job: { steps: { id: string }[]; checkGroups?: CheckGroup[] | null }): CheckGroup[] {
  if (job.checkGroups?.length) return job.checkGroups;
  return [{ id: ALL_GROUP_ID, name: "All checks", steps: job.steps.map((s) => s.id), target: 100, headline: true }];
}

export const isHeadline = (g: Pick<CheckGroup, "headline">) => g.headline !== false;

export function groupOfStep(groups: CheckGroup[], stepId: string): CheckGroup | undefined {
  return groups.find((g) => g.steps.includes(stepId));
}

// A read or receipt that failed in transit, not on the network's say: Uptime's side.
const TRANSIENT = /timed? ?out|fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|socket|-32603|internal error|HTTP 5\d\d|HTTP 429|rate.?limit|network error|not read back/i;

type StepLike = Pick<StepRun, "stepId" | "status" | "error" | "txHash" | "result"> & { chainStatus?: string };

/** How one decided step run ended (see the header). Its assertions are those on its step. */
export function stepOutcome(sr: StepLike, assertions: Assertion[] = []): CheckOutcome {
  switch (sr.status) {
    case "PENDING":
      return "pending";
    case "SUBMIT_FAILED":
      return "ours";
    case "ACCEPTED":
    case "FINALIZED":
      if (sr.error) return "fail"; // the contract raised: agreed on-chain
      return assertions.filter((a) => a.step === sr.stepId).every((a) => checkAssertion(sr.result, a)) ? "ok" : "fail";
    case "UNDETERMINED":
      return "fail";
    case "TIMEOUT":
      // The chain's own timeout, or no decision in 6h: the network's. A tx we could not read: ours.
      if (sr.chainStatus || !sr.error || /no decision|no receipt/i.test(sr.error)) return "fail";
      return TRANSIENT.test(sr.error) ? "ours" : "fail";
    case "ERROR":
      // With a tx: decided on-chain (CANCELED, a revert). Without one (a read, a missing deploy):
      // ours when it failed in transit, else the contract's own answer.
      if (sr.txHash) return "fail";
      return sr.error && TRANSIENT.test(sr.error) ? "ours" : "fail";
    default:
      return "pending";
  }
}

/** One check's outcome, or many identical ones (`n`), from runs or from the SQL roll-up. */
export interface CheckCount {
  step: string;
  day?: string; // YYYY-MM-DD, UTC
  first: CheckOutcome;
  final: CheckOutcome;
  n: number;
}

export interface Tally {
  ok: number; // first try succeeded
  fail: number; // first try failed on the network
  ours: number; // Uptime-side: excluded from the rates
  pending: number;
  okAfterAppeal: number; // succeeded in the end (first try, or after the appeal)
  failAfterAppeal: number;
  appealed: number; // first try failed, appeal filed
}

export type GroupLevel = "green" | "amber" | "red" | "tracked" | "none";

export interface GroupScore extends Tally {
  id: string;
  name: string;
  steps: string[];
  target: number | null; // null = tracked only
  headline: boolean;
  rate: number | null; // first try: ok / (ok + fail), 0..1
  rateAfterAppeal: number | null;
  level: GroupLevel;
}

const emptyTally = (): Tally => ({ ok: 0, fail: 0, ours: 0, pending: 0, okAfterAppeal: 0, failAfterAppeal: 0, appealed: 0 });

function add(t: Tally, c: CheckCount): void {
  if (c.first === "ours" || c.final === "ours") {
    t.ours += c.n;
    return;
  }
  if (c.first === "pending") {
    t.pending += c.n;
    return;
  }
  if (c.first === "ok") t.ok += c.n;
  else t.fail += c.n;
  if (c.final === "ok") t.okAfterAppeal += c.n;
  else if (c.final === "fail") t.failAfterAppeal += c.n;
  if (c.first === "fail" && c.final !== "fail") t.appealed += c.n;
}

export const rateOf = (ok: number, fail: number): number | null => (ok + fail > 0 ? ok / (ok + fail) : null);

export function levelFor(t: Pick<Tally, "ok" | "fail">, target: number | null | undefined): GroupLevel {
  const r = rateOf(t.ok, t.fail);
  if (r === null) return "none";
  if (target === null || target === undefined) return "tracked";
  if (t.ok === 0 || r < 0.5) return "red";
  // Compare in whole hundredths of a percent, so 99% of 100 is exactly 99.
  return Math.round(r * 10_000) >= Math.round(target * 100) ? "green" : "amber";
}

function score(g: CheckGroup, t: Tally): GroupScore {
  const target = g.target ?? null;
  return {
    id: g.id,
    name: g.name,
    steps: g.steps,
    target,
    headline: isHeadline(g),
    ...t,
    rate: rateOf(t.ok, t.fail),
    rateAfterAppeal: rateOf(t.okAfterAppeal, t.failAfterAppeal),
    level: levelFor(t, target),
  };
}

/** Each group's score over all `counts` (checks of steps in no group are ignored). */
export function scoreGroups(groups: CheckGroup[], counts: CheckCount[]): GroupScore[] {
  return groups.map((g) => {
    const t = emptyTally();
    for (const c of counts) if (g.steps.includes(c.step)) add(t, c);
    return score(g, t);
  });
}

export interface GroupDay {
  day: string;
  groups: Record<string, Tally & { level: GroupLevel }>;
}

/** Per UTC day, oldest first: each group's tally and colour. Days with no check at all are absent. */
export function groupDays(groups: CheckGroup[], counts: CheckCount[]): GroupDay[] {
  const days = new Map<string, Map<string, Tally>>();
  for (const c of counts) {
    if (!c.day) continue;
    const g = groupOfStep(groups, c.step);
    if (!g) continue;
    if (!days.has(c.day)) days.set(c.day, new Map());
    const m = days.get(c.day)!;
    if (!m.has(g.id)) m.set(g.id, emptyTally());
    add(m.get(g.id)!, c);
  }
  return [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, m]) => ({
      day,
      groups: Object.fromEntries(
        groups.filter((g) => m.has(g.id)).map((g) => [g.id, { ...m.get(g.id)!, level: levelFor(m.get(g.id)!, g.target) }])
      ),
    }));
}

const WORST: GroupLevel[] = ["red", "amber", "green", "tracked", "none"];

/** The job's status: the worst level among its headline groups that have a target. */
export function headlineLevel(scores: Pick<GroupScore, "level" | "headline" | "target">[]): GroupLevel {
  const counted = scores.filter((s) => s.headline && s.target !== null).map((s) => s.level);
  if (counted.length === 0) return scores.some((s) => s.level === "tracked") ? "tracked" : "none";
  return WORST.find((l) => counted.includes(l)) ?? "none";
}

/** A run's checks rolled up per group: "fail" beats "ours" beats "pending" beats "ok". */
export function runGroups(groups: CheckGroup[], steps: { stepId: string; outcome?: CheckOutcome }[]): Record<string, CheckOutcome> {
  const out: Record<string, CheckOutcome> = {};
  for (const g of groups) {
    const o = steps.filter((s) => g.steps.includes(s.stepId)).map((s) => s.outcome ?? "pending");
    if (o.length === 0) continue;
    out[g.id] = o.includes("fail") ? "fail" : o.includes("ours") ? "ours" : o.includes("pending") ? "pending" : "ok";
  }
  return out;
}

/** A run's headline: did every headline group with a target pass? null while undecided or only ours. */
export function runHeadline(groups: CheckGroup[], byGroup: Record<string, CheckOutcome> | undefined): CheckOutcome | null {
  if (!byGroup) return null;
  const o = groups.filter((g) => isHeadline(g) && g.target !== undefined && byGroup[g.id]).map((g) => byGroup[g.id]);
  if (o.length === 0) return null;
  return o.includes("fail") ? "fail" : o.includes("pending") ? "pending" : o.includes("ours") ? "ours" : "ok";
}

export const LEVEL_LABEL: Record<GroupLevel, string> = {
  green: "On target",
  amber: "Below target",
  red: "Under 50%",
  tracked: "Tracked",
  none: "No data",
};

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Checks per UTC day, step and outcome: what repo.ts dailyChecks computes in SQL, for the memory
 * repo and the mock. A step without a stored outcome is scored from its status alone.
 */
export function countChecks(
  runs: { atMs: number; steps: (StepLike & { outcome?: CheckOutcome; firstOutcome?: CheckOutcome })[] }[]
): CheckCount[] {
  const m = new Map<string, CheckCount>();
  for (const r of runs) {
    for (const s of r.steps) {
      const final = s.outcome ?? stepOutcome(s);
      const first = s.firstOutcome ?? final;
      const day = dayOf(r.atMs);
      const k = `${day}|${s.stepId}|${first}|${final}`;
      const c = m.get(k) ?? { day, step: s.stepId, first, final, n: 0 };
      c.n++;
      m.set(k, c);
    }
  }
  return [...m.values()].sort((a, b) => a.day!.localeCompare(b.day!) || a.step.localeCompare(b.step));
}
