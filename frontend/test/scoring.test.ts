// Check groups and scoring (lib/jobs/scoring.ts): the same rules for every job, the Heartbeat included.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkGroupsOf,
  countChecks,
  groupDays,
  headlineLevel,
  levelFor,
  runGroups,
  runHeadline,
  scoreGroups,
  stepOutcome,
  type CheckCount,
} from "@/lib/jobs/scoring";
import { validateCheckGroups, validateJobInput } from "@/lib/jobs/spec";
import { MIGRATION_017_SQL } from "@/lib/jobs/repo";
import { HEARTBEAT_GROUPS, HEARTBEAT_PROBE_IDS, checkIdOf } from "@/lib/heartbeat/groups";
import { groupSummary, heartbeatChecks, recordOutcome } from "@/lib/heartbeat/summary";
import type { ProbeRecord } from "@/lib/heartbeat/types";
import type { CheckGroup, Step } from "@/lib/jobs/types";
import { draftFromTemplate, groupErrors, toNewJob } from "@/components/jobs/draft";

const C1 = "0x1111111111111111111111111111111111111111";
const W = (id: string, extra: Partial<Step> = {}): Step => ({ kind: "write", id, contract: C1, method: "ping", args: [], ...extra }) as Step;
const c = (step: string, first: CheckCount["first"], n = 1, day = "2026-12-01", final = first): CheckCount => ({ step, day, first, final, n });

describe("step outcomes", () => {
  it("separates the network's failures from Uptime's", () => {
    expect(stepOutcome({ stepId: "a", status: "ACCEPTED" })).toBe("ok");
    expect(stepOutcome({ stepId: "a", status: "ACCEPTED", error: "raised" })).toBe("fail");
    expect(stepOutcome({ stepId: "a", status: "ACCEPTED", result: 1 }, [{ step: "a", op: "eq", expected: 2 }])).toBe("fail");
    expect(stepOutcome({ stepId: "a", status: "UNDETERMINED" })).toBe("fail");
    expect(stepOutcome({ stepId: "a", status: "SUBMIT_FAILED", error: "rpc down" })).toBe("ours");
    expect(stepOutcome({ stepId: "a", status: "TIMEOUT", error: "no decision after 6h" })).toBe("fail");
    expect(stepOutcome({ stepId: "a", status: "TIMEOUT", error: "fetch failed" })).toBe("ours");
    expect(stepOutcome({ stepId: "a", status: "ERROR", txHash: "0x1", error: "CANCELED" })).toBe("fail");
    expect(stepOutcome({ stepId: "a", status: "ERROR", error: "HTTP 503" })).toBe("ours");
    expect(stepOutcome({ stepId: "a", status: "PENDING" })).toBe("pending");
  });
});

describe("levels", () => {
  it("green at or above target, amber below, red under 50% or nothing ok, tracked without a target", () => {
    expect(levelFor({ ok: 99, fail: 1 }, 99)).toBe("green");
    expect(levelFor({ ok: 98, fail: 2 }, 99)).toBe("amber");
    expect(levelFor({ ok: 4, fail: 5 }, 99)).toBe("red");
    expect(levelFor({ ok: 0, fail: 1 }, 0)).toBe("red");
    expect(levelFor({ ok: 0, fail: 0 }, 99)).toBe("none");
    expect(levelFor({ ok: 1, fail: 9 }, undefined)).toBe("tracked");
  });

  it("scores groups on the first try, ignores Uptime-side misses, and keeps after-appeal apart", () => {
    const g: CheckGroup[] = [
      { id: "core", name: "Core", steps: ["a"], target: 99 },
      { id: "x", name: "X", steps: ["b"], target: 90, headline: false },
    ];
    const counts = [c("a", "ok", 99), c("a", "fail", 1, "2026-12-01", "ok"), c("a", "ours", 50), c("b", "fail", 2, "2026-12-02"), c("b", "ok", 8, "2026-12-02")];
    const [core, x] = scoreGroups(g, counts);
    expect(core).toMatchObject({ ok: 99, fail: 1, ours: 50, okAfterAppeal: 100, failAfterAppeal: 0, appealed: 1, level: "green", rate: 0.99, rateAfterAppeal: 1 });
    expect(x).toMatchObject({ ok: 8, fail: 2, level: "amber", headline: false });
    expect(headlineLevel([core, x])).toBe("green");
    expect(groupDays(g, counts).map((d) => [d.day, Object.keys(d.groups)])).toEqual([
      ["2026-12-01", ["core"]],
      ["2026-12-02", ["x"]],
    ]);
  });

  it("rolls a run up per group, and its headline over the headline groups only", () => {
    const g = HEARTBEAT_GROUPS;
    const by = runGroups(g, [
      { stepId: "canary", outcome: "ok" },
      { stepId: "bump", outcome: "ours" },
      { stepId: "r7-card", outcome: "fail" },
    ]);
    expect(by).toEqual({ core: "ours", vision: "fail" });
    expect(runHeadline(g, by)).toBe("ours");
    expect(runHeadline(g, { core: "ok", vision: "fail" })).toBe("ok");
  });

  it("the default group is every step at 100%, so existing jobs keep today's behaviour", () => {
    expect(checkGroupsOf({ steps: [{ id: "a" }, { id: "b" }] })).toEqual([{ id: "all", name: "All checks", steps: ["a", "b"], target: 100, headline: true }]);
    const runs = [{ atMs: Date.UTC(2026, 11, 1, 5), steps: [{ stepId: "a", status: "ACCEPTED" as const }, { stepId: "b", status: "SUBMIT_FAILED" as const }] }];
    expect(countChecks(runs)).toEqual([c("a", "ok"), c("b", "ours")]);
  });
});

describe("check groups in the job spec", () => {
  const steps = [W("a"), W("b")];
  it("accepts groups that cover every step once, with a headline target", () => {
    expect(validateCheckGroups(undefined, steps)).toBeNull();
    expect(validateCheckGroups([], steps)).toBeNull();
    expect(
      validateCheckGroups(
        [
          { id: "up", name: "Up", steps: ["a"], target: 99.5 },
          { id: "extra", name: "Extra", steps: ["b"], headline: false },
        ],
        steps
      )
    ).toEqual([
      { id: "up", name: "Up", steps: ["a"], target: 99.5 },
      { id: "extra", name: "Extra", steps: ["b"], headline: false },
    ]);
  });

  it("refuses gaps, overlaps, bad targets and no headline", () => {
    expect(() => validateCheckGroups([{ id: "up", name: "Up", steps: ["a"], target: 99 }], steps)).toThrow(/needs a check group/);
    expect(() => validateCheckGroups([{ id: "up", name: "Up", steps: ["a", "b"], target: 99 }, { id: "x", name: "X", steps: ["b"] }], steps)).toThrow(/two check groups/);
    expect(() => validateCheckGroups([{ id: "up", name: "Up", steps: ["a", "b"], target: 101 }], steps)).toThrow(/target/);
    expect(() => validateCheckGroups([{ id: "up", name: "Up", steps: ["a", "b"] }], steps)).toThrow(/with a target/);
    expect(() => validateCheckGroups([{ id: "up", name: "Up", steps: ["a", "b"], target: 9, headline: "yes" }], steps)).toThrow(/headline/);
    expect(() => validateCheckGroups([{ id: "up", name: "Up", steps: ["zz"], target: 9 }], steps)).toThrow(/no step/);
  });

  it("appeal on failure is a write option, refused on Studio", () => {
    const body = { name: "x", schedule: { everyMinutes: 60 }, steps: [W("a", { appealOnFailure: true } as Partial<Step>)] };
    expect(validateJobInput({ ...body, network: "bradbury" }).steps[0]).toMatchObject({ appealOnFailure: true });
    expect(() => validateJobInput({ ...body, network: "studio" })).toThrow(/appeal/i);
  });

  it("the wizard round-trips groups and the appeal option", () => {
    const groups: CheckGroup[] = [
      { id: "uptime", name: "Uptime", steps: ["a"], target: 99 },
      { id: "extra", name: "Extra", steps: ["b"], headline: false },
    ];
    const d = draftFromTemplate({ name: "x", steps: [W("a", { appealOnFailure: true } as Partial<Step>), W("b")], checkGroups: groups }, "bradbury");
    expect(groupErrors(d.groups, d.steps)).toEqual([]);
    const out = toNewJob(d);
    expect(out.checkGroups).toEqual(groups);
    expect(out.steps[0]).toMatchObject({ appealOnFailure: true });
    expect(toNewJob({ ...d, network: "studio" }).steps[0]).not.toHaveProperty("appealOnFailure");
    expect(groupErrors(d.groups, [...d.steps, { ...d.steps[1], id: "c", group: "" }])).toEqual(['Pick a check group for "c".']);
    expect(toNewJob(draftFromTemplate({ name: "x", steps: [W("a")] }, "bradbury"))).not.toHaveProperty("checkGroups");
  });

  it("migration 017 runs as committed (the self-apply copy matches the file)", () => {
    const file = readFileSync(new URL("../migrations/017_check_groups.sql", import.meta.url), "utf8");
    const strip = (s: string) =>
      s
        .split("\n")
        .map((l) => l.replace(/--.*$/, "").trim())
        .filter(Boolean)
        .join(" ");
    expect(strip(MIGRATION_017_SQL)).toBe(strip(file));
  });
});

describe("the Heartbeat's groups", () => {
  it("cover every check exactly once, core first", () => {
    const all = HEARTBEAT_GROUPS.flatMap((g) => g.steps);
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort()).toEqual(["bump", "canary", "status", ...HEARTBEAT_PROBE_IDS].sort());
    expect(HEARTBEAT_GROUPS.filter((g) => g.headline !== false).map((g) => g.id)).toEqual(["core"]);
    // Valid as a user's job would be (the validator drops the default `headline: true`).
    expect(validateCheckGroups(HEARTBEAT_GROUPS, all.map((id) => W(id)))).toEqual(HEARTBEAT_GROUPS.map(({ headline, ...g }) => (headline === false ? { ...g, headline } : g)));
  });

  const rec = (o: Partial<ProbeRecord>): ProbeRecord => ({ id: "1:llm:r1-extract", tick: 1, kind: "llm", type: "web", qid: "r1-extract", submittedAt: 1_796_083_200, ...o }) as ProbeRecord;

  it("score graded records: correct is ok, wrong is a network failure, unread or unsent is ours", () => {
    expect(recordOutcome(rec({ status: "ACCEPTED", grade: "correct" }))).toBe("ok");
    expect(recordOutcome(rec({ status: "ACCEPTED", grade: "wrong" }))).toBe("fail");
    expect(recordOutcome(rec({ status: "ACCEPTED" }))).toBe("ours");
    expect(recordOutcome(rec({ status: "SUBMIT_FAILED" }))).toBe("ours");
    expect(recordOutcome(rec({ status: "UNRESOLVED" }))).toBe("ours");
    expect(recordOutcome(rec({ status: "UNDETERMINED" }))).toBe("fail");
    expect(checkIdOf({ kind: "deploy" })).toBe("canary");
    expect(checkIdOf({ kind: "appeal", qid: "r1-extract" })).toBeNull();
  });

  it("count an upheld failure appeal after-appeal only, and keep failure appeals out of the benchmark", () => {
    const failed = rec({ status: "UNDETERMINED" });
    const ap = rec({ id: "1:appeal:r1-extract", kind: "appeal", appealOf: failed.id, appealReason: "failure", status: "ACCEPTED", grade: "correct" });
    const core = rec({ id: "1:write:", kind: "write", type: "write", qid: undefined, status: "SUBMIT_FAILED", retried: true });
    expect(heartbeatChecks([failed, ap, core])).toEqual([
      { step: "r1-extract", day: "2026-12-01", first: "fail", final: "ok", n: 1 },
      { step: "bump", day: "2026-12-01", first: "ours", final: "ours", n: 1 },
    ]);
    const s = groupSummary([failed, ap, core]);
    expect(s.groups.find((g) => g.id === "web-llm")).toMatchObject({ ok: 0, fail: 1, okAfterAppeal: 1, appealed: 1, level: "red" });
    expect(s.groups.find((g) => g.id === "core")).toMatchObject({ ours: 1, level: "none" });
    expect(s.headline).toBe("none");
    expect(s.uptimeSide).toEqual({ notSent: 1, notReadBack: 0, noGrade: 0, retried: 1 });
    expect(s.failureAppeals).toMatchObject({ total: 1 });
  });
});
