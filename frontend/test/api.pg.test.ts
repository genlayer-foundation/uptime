// End-to-end through the real route handlers, real SQL and a real SIWE
// signature, against a throwaway local Postgres. Skipped unless
// TEST_DATABASE_URL is set (it DROPS the public schema of that database):
//   createdb uptime_test
//   TEST_DATABASE_URL=postgres://localhost/uptime_test npx vitest run
import { spawnSync } from "node:child_process";
import path from "node:path";
import pg from "pg";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Job, Run } from "@/lib/jobs/types";

const url = process.env.TEST_DATABASE_URL;
const BASE = "http://localhost:3000";
const C1 = "0x1111111111111111111111111111111111111111";

describe.skipIf(!url)("API against Postgres", () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let cookie = "";

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await c.end();
    const r = spawnSync("node", [path.join(__dirname, "..", "scripts", "migrate.mjs")], {
      env: { ...process.env, DATABASE_URL: url },
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(r.stderr);
    expect(r.stdout).toMatch(/applied 001_init\.sql[\s\S]*applied 010_alerts\.sql/);
    process.env.DATABASE_URL = url;
    process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-0123";
  });

  afterAll(async () => {
    const { getPool } = await import("@/lib/jobs/db");
    await getPool().end();
  });

  const req = (p: string, init: RequestInit = {}) =>
    new Request(`${BASE}${p}`, { ...init, headers: { "content-type": "application/json", cookie, ...(init.headers ?? {}) } });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

  it("refuses user routes without a session", async () => {
    const { GET } = await import("@/app/api/jobs/route");
    expect((await GET(req("/api/jobs"))).status).toBe(401);
  });

  it("signs in with a wallet signature (SIWE), single-use nonce", async () => {
    const nonceRoute = await import("@/app/api/auth/nonce/route");
    const verify = await import("@/app/api/auth/verify/route");
    const me = await import("@/app/api/me/route");
    const { nonce } = await (await nonceRoute.POST()).json();
    const message = createSiweMessage({
      address: account.address, chainId: 4221, domain: "localhost:3000", nonce, uri: BASE, version: "1",
      statement: "Sign in to GenLayer Uptime",
    });
    const signature = await account.signMessage({ message });
    const res = await verify.POST(req("/api/auth/verify", { method: "POST", body: JSON.stringify({ message, signature }) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ wallet: account.address.toLowerCase(), studioAllowed: false });
    cookie = res.headers.get("set-cookie")!.split(";")[0];
    const again = await verify.POST(req("/api/auth/verify", { method: "POST", body: JSON.stringify({ message, signature }) }));
    expect(again.status).toBe(401); // nonce spent
    expect(await (await me.GET(req("/api/me"))).json()).toMatchObject({ ready: true, wallet: account.address.toLowerCase() });
  });

  it("rejects a signature from a different wallet", async () => {
    const nonceRoute = await import("@/app/api/auth/nonce/route");
    const verify = await import("@/app/api/auth/verify/route");
    const { nonce } = await (await nonceRoute.POST()).json();
    const message = createSiweMessage({ address: account.address, chainId: 4221, domain: "localhost:3000", nonce, uri: BASE, version: "1" });
    const signature = await privateKeyToAccount(generatePrivateKey()).signMessage({ message });
    const res = await verify.POST(new Request(`${BASE}/api/auth/verify`, { method: "POST", body: JSON.stringify({ message, signature }) }));
    expect(res.status).toBe(401);
  });

  const body = (network: string) =>
    JSON.stringify({
      name: "check", network, schedule: { everyMinutes: 5 },
      steps: [
        { id: "call", kind: "write", contract: C1, method: "check_url", args: ["{{job_id}}", "{{run_id}}", "https://example.com", 0, ""] },
        { id: "result", kind: "read", contract: C1, method: "get_run", args: ["{{relayer}}", "{{job_id}}", "{{run_id}}"] },
      ],
      assertions: [{ step: "result", path: "result.ok", op: "eq", expected: true }],
    });

  it("refuses a Studio create from a non-allowlisted wallet (403) and stores nothing", async () => {
    const { POST, GET } = await import("@/app/api/jobs/route");
    const res = await POST(req("/api/jobs", { method: "POST", body: body("studio") }));
    expect(res.status).toBe(403);
    expect((await (await GET(req("/api/jobs"))).json()).jobs).toEqual([]);
  });

  it("refuses a cross-site mutation", async () => {
    const { POST } = await import("@/app/api/jobs/route");
    const res = await POST(req("/api/jobs", { method: "POST", body: body("bradbury"), headers: { origin: "https://evil.example" } }));
    expect(res.status).toBe(403);
  });

  it("CRUD on Bradbury: draft create, list, read, edit, pause/resume gate, runs, delete", async () => {
    const jobs = await import("@/app/api/jobs/route");
    const one = await import("@/app/api/jobs/[id]/route");
    const pause = await import("@/app/api/jobs/[id]/pause/route");
    const resume = await import("@/app/api/jobs/[id]/resume/route");
    const runs = await import("@/app/api/jobs/[id]/runs/route");

    const res = await jobs.POST(req("/api/jobs", { method: "POST", body: body("bradbury") }));
    expect(res.status).toBe(201);
    const { job, status } = (await res.json()) as { job: Job; status: { state: string } };
    expect(job.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(job).toMatchObject({ network: "bradbury", paused: true, schedule: { everyMinutes: 5 }, owner: account.address.toLowerCase() });
    expect(job.poolId).toBe(`0x${"0".repeat(32)}${job.id.replaceAll("-", "")}`);
    expect(status.state).toBe("draft");

    const list = await (await jobs.GET(req("/api/jobs"))).json();
    expect(list.jobs).toHaveLength(1);
    expect(list.meta[job.id]).toMatchObject({ lastRun: null, status: { state: "draft" } });

    expect((await (await one.GET(req(`/api/jobs/${job.id}`), ctx(job.id))).json()).owner).toBe(true);
    const edited = await one.PATCH(req(`/api/jobs/${job.id}`, { method: "PATCH", body: JSON.stringify({ name: "renamed", schedule: { cron: "*/10 * * * *" } }) }), ctx(job.id));
    expect((await edited.json()).job).toMatchObject({ name: "renamed", schedule: { cron: "*/10 * * * *" } });
    const bad = await one.PATCH(req(`/api/jobs/${job.id}`, { method: "PATCH", body: JSON.stringify({ schedule: { everyMinutes: 1 } }) }), ctx(job.id));
    expect(bad.status).toBe(400);

    // No pool contract configured and not allowlisted: resume refused (409).
    expect((await resume.POST(req(`/api/jobs/${job.id}/resume`, { method: "POST" }), ctx(job.id))).status).toBe(409);
    expect((await (await pause.POST(req(`/api/jobs/${job.id}/pause`, { method: "POST" }), ctx(job.id))).json()).status.state).toBe("paused");

    expect(await (await runs.GET(req(`/api/jobs/${job.id}/runs`), ctx(job.id))).json()).toEqual({ runs: [] });

    // Another visitor (no cookie) cannot see it; a junk id is a 404.
    expect((await one.GET(new Request(`${BASE}/api/jobs/${job.id}`), ctx(job.id))).status).toBe(404);
    expect((await one.GET(req("/api/jobs/12"), ctx("12"))).status).toBe(404);

    expect((await one.DELETE(req(`/api/jobs/${job.id}`, { method: "DELETE" }), ctx(job.id))).status).toBe(200);
    expect((await (await jobs.GET(req("/api/jobs"))).json()).jobs).toEqual([]);
  });

  it("operators (UPTIME_ADMIN_WALLETS) list all jobs and pause any; others get 403/404", async () => {
    const jobs = await import("@/app/api/jobs/route");
    const pause = await import("@/app/api/jobs/[id]/pause/route");
    const me = await import("@/app/api/me/route");
    const { job } = (await (await jobs.POST(req("/api/jobs", { method: "POST", body: body("bradbury") }))).json()) as { job: Job };
    delete process.env.UPTIME_ADMIN_WALLETS;
    expect((await jobs.GET(req("/api/jobs?all=1"))).status).toBe(403);
    process.env.UPTIME_ADMIN_WALLETS = `0x${"9".repeat(40)}, ${account.address}`;
    try {
      expect((await (await me.GET(req("/api/me"))).json()).isAdmin).toBe(true);
      const all = await (await jobs.GET(req("/api/jobs?all=1"))).json();
      expect(all.jobs.map((j: Job) => j.id)).toContain(job.id);
      const p = await pause.POST(req(`/api/jobs/${job.id}/pause`, { method: "POST" }), ctx(job.id));
      expect((await p.json()).status).toMatchObject({ state: "paused", reason: `paused by operator ${account.address.toLowerCase()}` });
    } finally {
      delete process.env.UPTIME_ADMIN_WALLETS;
    }
  });

  it("serves presets and public jobs without auth", async () => {
    const presets = await import("@/app/api/presets/route");
    const jobs = await import("@/app/api/jobs/route");
    const p = await (await presets.GET(new Request(`${BASE}/api/presets?network=studio`))).json();
    expect(p.presets.map((x: { id: string }) => x.id)).toEqual(
      ["heartbeat", "chain-heartbeat", "call-evm", "check-url", "check-api", "ask", "call-contract", "deploy-contract", "deploy-then-call"]
    );
    expect((await (await jobs.GET(new Request(`${BASE}/api/jobs?public=1`))).json()).jobs).toEqual([]);
  });

  it("manual runs (Run now): one in flight, 60 s apart, hash recorded once, never billed", async () => {
    const { PgRepo } = await import("@/lib/jobs/repo");
    const { getPool } = await import("@/lib/jobs/db");
    const { newId, poolIdFor } = await import("@/lib/jobs/ids");
    const repo = new PgRepo(getPool());
    const now = Math.floor(Date.now() / 1000);
    const id = newId();
    await repo.createJob({
      id, owner: account.address.toLowerCase(), name: "m", network: "bradbury", preset: null,
      schedule: { everyMinutes: 60 }, steps: [{ id: "w", kind: "write", contract: C1, method: "ping", args: [] }],
      assertions: [], state: "active", public: false, poolId: poolIdFor(id),
      schedules: [{ action: "job", intervalSec: 3600, cron: null, anchorAt: now, nextDueAt: now + 3600, lastSlotAt: null }],
    });
    const mk = (t: number) => ({ id: newId(), jobId: id, group: "manual", scheduledFor: t, state: "RUNNING" as const, cursor: 1, meta: { manual: true, runner: C1, total: 1 } });
    const first = await repo.createManualRun(mk(now), now, 60, 1800);
    expect(first).not.toBeNull();
    // concurrent starts: at most one more gets through, and only after the gap AND once the first is done
    const racing = await Promise.all([repo.createManualRun(mk(now + 1), now + 1, 60, 1800), repo.createManualRun(mk(now + 2), now + 2, 60, 1800)]);
    expect(racing).toEqual([null, null]);
    expect(await repo.createManualRun(mk(now + 120), now + 120, 60, 1800)).toBeNull(); // first still RUNNING
    const hash = `0x${"ab".repeat(32)}`;
    await repo.saveStepRun(first!.id, { idx: 0, stepId: "w", kind: "write", status: "ACCEPTED", txHash: hash, submittedAt: now, resolvedAt: now + 5, gasWei: "9" });
    await repo.updateRun(first!.id, { state: "DONE", pass: false, meta: { manual: true, runner: C1, total: 1 } });
    expect(await repo.txHashUsed(hash.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(await repo.manualRunBlocked(id, now + 30, 60, 1800)).toBe(true);
    expect(await repo.manualRunBlocked(id, now + 61, 60, 1800)).toBe(false);
    expect(await repo.createManualRun(mk(now + 61), now + 61, 60, 1800)).not.toBeNull();
    expect((await repo.unsettled("bradbury", now + 10_000, 100, { feeLines: true })).filter((l) => l.jobId === id)).toEqual([]);
    expect(await repo.consecutiveFailures(id)).toBe(0);
    expect((await repo.getRun(first!.id))!.meta).toEqual({ manual: true, runner: C1, total: 1 });
    await getPool().query("DELETE FROM jobs WHERE id = $1", [id]);
  });

  it("the calendar: scheduled runs per UTC day, public jobs to anyone, private ones to the owner only", async () => {
    const { PgRepo } = await import("@/lib/jobs/repo");
    const { getPool } = await import("@/lib/jobs/db");
    const { newId, poolIdFor } = await import("@/lib/jobs/ids");
    const daysRoute = await import("@/app/api/jobs/[id]/days/route");
    const repo = new PgRepo(getPool());
    const now = Math.floor(Date.now() / 1000);
    const today = Math.floor(now / 86_400) * 86_400;
    const id = newId();
    await repo.createJob({
      id, owner: account.address.toLowerCase(), name: "cal", network: "bradbury", preset: null,
      schedule: { everyMinutes: 5 }, steps: [{ id: "w", kind: "write", contract: C1, method: "ping", args: [] }],
      assertions: [], state: "active", public: false, poolId: poolIdFor(id),
      schedules: [{ action: "job", intervalSec: 300, cron: null, anchorAt: now, nextDueAt: now + 300, lastSlotAt: null }],
    });
    const run = async (t: number, state: "DONE" | "SKIPPED" | "RUNNING", pass: boolean | null, group = "job") => {
      const r = await repo.createRun({ id: newId(), jobId: id, group, scheduledFor: t, state });
      if (state === "DONE") await repo.updateRun(r!.id, { state: "DONE", pass });
    };
    await run(today - 86_400 + 60, "DONE", true); // yesterday
    await run(today + 60, "DONE", true);
    await run(today + 360, "DONE", false);
    await run(today + 660, "SKIPPED", null);
    await run(today + 960, "RUNNING", null); // in flight: not counted
    await run(today + 1260, "DONE", false, "manual"); // Run now: not counted
    await run(today - 400 * 86_400, "DONE", true); // older than a year
    const expected = [
      { day: new Date((today - 86_400) * 1000).toISOString().slice(0, 10), passed: 1, failed: 0, skipped: 0 },
      { day: new Date(today * 1000).toISOString().slice(0, 10), passed: 1, failed: 1, skipped: 1 },
    ];
    expect(await repo.dailyRuns(id, now - 365 * 86_400)).toEqual(expected);
    const res = await daysRoute.GET(req(`/api/jobs/${id}/days`), ctx(id));
    const body = await res.json();
    // `days` is unchanged; the check groups ride along (these runs have no step rows: no checks).
    expect(body.days).toEqual(expected);
    expect(body.groups).toEqual([{ id: "all", name: "All checks", steps: ["w"], target: 100, headline: true }]);
    expect(body.groupDays).toEqual([]);
    expect(Object.keys(body.scores)).toEqual(["1", "7", "30"]);
    // Private job: a visitor without a session gets a 404; public: anyone.
    expect((await daysRoute.GET(new Request(`${BASE}/api/jobs/${id}/days`), ctx(id))).status).toBe(404);
    await repo.updateJob(id, { public: true });
    expect((await daysRoute.GET(new Request(`${BASE}/api/jobs/${id}/days`), ctx(id))).status).toBe(200);
    await repo.updateJob(id, { public: false }); // leave the public list as the later tests expect it
  });

  it("the SQL executor path: claim once, chain steps, record, export, settle", async () => {
    const { PgRepo } = await import("@/lib/jobs/repo");
    const { getPool } = await import("@/lib/jobs/db");
    const { dispatchDue, reconcile, toPublicRun, ensureHeartbeatJob } = await import("@/lib/jobs/executor");
    const { toRows } = await import("@/lib/jobs/export");
    const { settle } = await import("@/lib/jobs/pool/pool");
    const { newId, poolIdFor } = await import("@/lib/jobs/ids");
    const repo = new PgRepo(getPool());
    const now = Math.floor(Date.now() / 1000);
    const id = newId();
    await repo.createJob({
      id, owner: account.address.toLowerCase(), name: "x", network: "bradbury", preset: null,
      schedule: { everyMinutes: 5 },
      steps: [
        { id: "d", kind: "deploy", preset: "canary", args: ["{{slot}}"] },
        { id: "r", kind: "read", contract: "$d.address", method: "get_tick", args: [] },
      ],
      assertions: [{ step: "r", op: "gt", expected: 0 }],
      state: "active", poolId: poolIdFor(id),
      schedules: [{ action: "job", intervalSec: 300, cron: null, anchorAt: now - 600, nextDueAt: now - 600, lastSlotAt: null }],
    });
    expect(await repo.claimSlot(id, "job", now - 1, now, now + 300)).toBe(false);

    const client = {
      deployContract: async () => "0xd0" as `0x${string}`,
      writeContract: async () => "0xw0",
      readContract: async () => BigInt(5),
      getTransaction: async () => ({ statusName: "ACCEPTED", createdTimestamp: "10", lastVoteTimestamp: "22", txDataDecoded: { contractAddress: C1 } }),
    };
    const deps = {
      repo, gate: { allowlist: new Set<string>(), funding: async () => ({ ok: true }) },
      clientFor: () => client, relayerFor: () => C1, nowSec: () => now, deployPresets: { studio: { canary: "# canary" }, bradbury: { canary: "# canary" } },
      runCostWei: () => BigInt(7),
    };
    expect((await dispatchDue(deps)).started).toBe(1);
    expect((await dispatchDue(deps)).started).toBe(0); // claimed once
    await reconcile(deps);
    const [run] = await repo.listRuns(id, 5);
    const pub: Run = toPublicRun(run);
    expect(pub.pass).toBe(true);
    expect(pub.steps).toEqual([
      { stepId: "d", status: "ACCEPTED", txHash: "0xd0", result: { address: C1, execution: null }, timeToAcceptedMs: 12_000, gasGen: "0.000000000000000007", outcome: "ok" },
      expect.objectContaining({ stepId: "r", status: "ACCEPTED", result: 5, outcome: "ok" }),
    ]);
    // Scored when decided, stored with the step (migration 017), and rolled up per group.
    expect(run.steps.map((s) => s.outcome)).toEqual(["ok", "ok"]);
    expect(toPublicRun(run, (await repo.getJob(id))!).groups).toEqual({ all: "ok" });
    expect(await repo.lastDeployAddress(id, "d")).toBe(C1);
    expect(toRows([run])[0]).toMatchObject({ runId: run.id, jobId: id, stepId: "d", status: "ACCEPTED", pass: true, pass_num: 1, latency_sec: 12, timeToAcceptedMs: 12_000, tx: "0xd0", txHash: "0xd0", gasGen: "0.000000000000000007" });

    // Settlement: one line (the deploy), charged once.
    const charge = async () => ({ hash: "0xc0" as `0x${string}`, outcomes: [{ charged: true }], chargedWei: "7" });
    const charger = { lastSettlement: async () => BigInt(0), simulate: async () => undefined, charge };
    expect(await settle(repo, now + 10, { enabled: true, charger: async () => charger })).toMatchObject({ lines: 1, charged: 1, onchainId: "1" });
    expect(await repo.unsettled("bradbury", now + 10, 10)).toEqual([]);
    expect(await repo.consecutiveFailures(id)).toBe(0);

    const hb = await ensureHeartbeatJob(repo, C1, C1, now);
    expect((await ensureHeartbeatJob(repo, C1, C1, now))!.id).toBe(hb!.id);
    const jobs = await import("@/app/api/jobs/route");
    const pub2 = await (await jobs.GET(new Request(`${BASE}/api/jobs?public=1`))).json();
    expect(pub2.jobs.map((j: Job) => j.name)).toEqual(["Bradbury Heartbeat"]);
    // Migration 016 lets a job be on Clarke: the Clarke Heartbeat, a second system job.
    const clarke = await ensureHeartbeatJob(repo, C1, C1, now, "clarke");
    expect(clarke!.id).not.toBe(hb!.id);
    expect((await repo.findSystemJob("clarke", "heartbeat"))!.id).toBe(clarke!.id);
    const pub3 = await (await jobs.GET(new Request(`${BASE}/api/jobs?public=1`))).json();
    expect(pub3.jobs.map((j: Job) => `${j.name}:${j.network}`).sort()).toEqual(["Bradbury Heartbeat:bradbury", "Clarke Heartbeat:clarke"]);
    await repo.updateJob(clarke!.id, { public: false });
  });

  it("a user's Clarke job: created through the API as a draft, run, and settled on the shared pool", async () => {
    const { POST } = await import("@/app/api/jobs/route");
    const res = await POST(req("/api/jobs", { method: "POST", body: JSON.stringify({
      name: "clarke ping", network: "clarke", schedule: { everyMinutes: 5 },
      steps: [{ id: "w", kind: "write", contract: C1, method: "ping", args: ["{{job_id}}"] }],
    }) }));
    expect(res.status).toBe(201);
    const made: Job = (await res.json()).job;
    expect(made).toMatchObject({ network: "clarke", state: "draft" });
    expect(made.poolId).toMatch(/^0x[0-9a-f]{64}$/);

    const { PgRepo } = await import("@/lib/jobs/repo");
    const { getPool } = await import("@/lib/jobs/db");
    const { dispatchDue, reconcile } = await import("@/lib/jobs/executor");
    const { settle } = await import("@/lib/jobs/pool/pool");
    const repo = new PgRepo(getPool());
    const now = Math.floor(Date.now() / 1000);
    const row = (await repo.getJob(made.id))!;
    await repo.updateJob(made.id, { state: "active" });
    await repo.replaceSchedules(made.id, [{ ...row.schedules[0], nextDueAt: now - 60, anchorAt: now - 60 }]);
    const used: string[] = [];
    const client = {
      deployContract: async () => "0xd1" as `0x${string}`,
      writeContract: async () => "0xc1a",
      readContract: async () => BigInt(1),
      getTransaction: async () => ({ statusName: "ACCEPTED", createdTimestamp: "10", lastVoteTimestamp: "20" }),
    };
    const deps = {
      repo, gate: { allowlist: new Set<string>(), funding: async () => ({ ok: true }) },
      clientFor: (n: string) => (used.push(n), client), relayerFor: () => "0x3333333333333333333333333333333333333333", nowSec: () => now,
      deployPresets: {}, runCostWei: () => BigInt(3), networkClosed: async () => null,
    };
    expect((await dispatchDue(deps as never)).started).toBe(1);
    await reconcile(deps as never);
    expect(used).toContain("clarke");
    expect(await repo.unsettled("bradbury", now + 10, 10)).toEqual([]);
    expect(await repo.unsettled("clarke", now + 10, 10)).toHaveLength(1);
    // One pool contract: Clarke's settlement id continues past Bradbury's (1), even if the chain lags.
    const charge = async () => ({ hash: "0xc2" as `0x${string}`, outcomes: [{ charged: true }], chargedWei: "3" });
    const charger = { lastSettlement: async () => BigInt(0), simulate: async () => undefined, charge };
    expect(await settle(repo, now + 10, { enabled: true, charger: async () => charger, network: "clarke" })).toMatchObject({
      network: "clarke", lines: 1, charged: 1, onchainId: "2",
    });
    expect(await repo.unsettled("clarke", now + 10, 10)).toEqual([]);
    await repo.updateJob(made.id, { state: "deleted" });
  });

  it("check groups: migration 017 applies itself, renames the Heartbeat's probe steps, and scores per day", async () => {
    const { PgRepo, resetScoringSchemaCache } = await import("@/lib/jobs/repo");
    const { getPool } = await import("@/lib/jobs/db");
    const { newId, poolIdFor } = await import("@/lib/jobs/ids");
    const pool = getPool();
    const repo = new PgRepo(pool);
    const now = Math.floor(Date.now() / 1000);
    // A Heartbeat-like system job with a pre-017 "probe" step run, and a user job with groups.
    const hbId = newId();
    await pool.query("DELETE FROM jobs WHERE system AND preset = 'heartbeat' AND network = 'studio'");
    await repo.createJob({
      id: hbId, owner: account.address.toLowerCase(), name: "hb", network: "studio", preset: "heartbeat", system: true,
      schedule: { everyMinutes: 60 }, steps: [{ id: "r3-laws", kind: "write", contract: C1, method: "probe", args: [] }],
      assertions: [], state: "paused", public: false, poolId: poolIdFor(hbId), schedules: [],
    });
    const hbRun = (await repo.createRun({ id: newId(), jobId: hbId, group: "job", scheduledFor: now - 60, state: "RUNNING" }))!;
    await repo.saveStepRun(hbRun.id, { idx: 0, stepId: "probe", kind: "write", status: "ACCEPTED", txHash: "0x1", result: { qid: "r3-laws" } } as never);

    await pool.query(`ALTER TABLE step_runs DROP CONSTRAINT IF EXISTS step_runs_outcome_check;
      ALTER TABLE step_runs DROP CONSTRAINT IF EXISTS step_runs_first_outcome_check;
      ALTER TABLE step_runs DROP COLUMN outcome, DROP COLUMN first_outcome, DROP COLUMN appeal;
      ALTER TABLE jobs DROP COLUMN check_groups;
      DELETE FROM schema_migrations WHERE name = '017_check_groups.sql'`);
    resetScoringSchemaCache();
    // Reads without the columns still work; the first scoring call applies 017.
    expect((await repo.getJob(hbId))!.checkGroups).toBeNull();
    expect(await repo.dailyChecks(hbId, 0)).toEqual([expect.objectContaining({ step: "r3-laws", first: "ok", final: "ok" })]);
    expect((await repo.listRuns(hbId, 5))[0].steps.map((x) => x.stepId)).toEqual(["r3-laws"]);
    expect((await pool.query("SELECT 1 FROM schema_migrations WHERE name = '017_check_groups.sql'")).rowCount).toBe(1);

    const id = newId();
    const groups = [
      { id: "up", name: "Up", steps: ["a"], target: 99 },
      { id: "x", name: "X", steps: ["b"], headline: false },
    ];
    await repo.createJob({
      id, owner: account.address.toLowerCase(), name: "groups", network: "bradbury", preset: null, checkGroups: groups,
      schedule: { everyMinutes: 60 },
      steps: [{ id: "a", kind: "write", contract: C1, method: "m", args: [], appealOnFailure: true }, { id: "b", kind: "read", contract: C1, method: "v", args: [] }],
      assertions: [], state: "paused", public: false, poolId: poolIdFor(id), schedules: [],
    });
    expect((await repo.getJob(id))!.checkGroups).toEqual(groups);
    const run = (await repo.createRun({ id: newId(), jobId: id, group: "job", scheduledFor: now - 120, state: "RUNNING" }))!;
    expect(await repo.claimAppeal(run.id, 0, now)).toBe(false); // no step row yet
    await repo.saveStepRun(run.id, { idx: 0, stepId: "a", kind: "write", status: "UNDETERMINED", txHash: "0x2", outcome: "fail" } as never);
    await repo.saveStepRun(run.id, { idx: 1, stepId: "b", kind: "read", status: "ERROR", error: "fetch failed" } as never); // no outcome: derived
    expect(await repo.claimAppeal(run.id, 0, now)).toBe(true);
    expect(await repo.claimAppeal(run.id, 0, now)).toBe(false); // once
    const [a] = (await repo.listRuns(id, 1))[0].steps;
    expect(a.appeal).toMatchObject({ at: now, status: "claimed" });
    await repo.saveStepRun(run.id, { ...a, status: "ACCEPTED", outcome: "ok", firstOutcome: "fail", appeal: { at: now, rounds: 1, status: "UNDETERMINED", bondWei: "5" } });
    const day = new Date((now - 120) * 1000).toISOString().slice(0, 10);
    expect(await repo.dailyChecks(id, now - 86_400)).toEqual([
      { day, step: "a", first: "fail", final: "ok", n: 1 },
      { day, step: "b", first: "ours", final: "ours", n: 1 },
    ]);
    expect(await repo.appealJobsActive()).toBe(false); // paused
    await repo.updateJob(id, { state: "active" });
    expect(await repo.appealJobsActive()).toBe(true);
    await pool.query("DELETE FROM jobs WHERE id = ANY($1)", [[id, hbId]]);
  });

  it("the Postgres AlertsRepo round-trips the mailer's ledger", async () => {
    const { pgAlertsRepo } = await import("@/lib/jobs/alertsRepo");
    const { getPool } = await import("@/lib/jobs/db");
    const a = pgAlertsRepo(getPool());
    const w = account.address.toLowerCase();
    const now = new Date();
    const { recipient, created } = await a.upsertRecipient(w, "ops@example.com", now);
    expect(created).toBe(true);
    expect((await a.upsertRecipient(w, "ops@example.com", now)).created).toBe(false);
    expect(await a.confirmRecipient(recipient.id, now)).toBe(true);
    const { defaultRuleSettings } = await import("@/lib/mailer/limits");
    const rule = { ...defaultRuleSettings(), jobId: "j1", ownerWallet: w, enabled: true, failAfter: 2, recipientIds: [recipient.id], onRecovery: false, digest: true, perJobPerDay: 7, cooldownMin: 30 };
    await a.setRule(rule, now);
    expect(await a.getRule("j1")).toEqual(rule);
    expect((await a.listDigestRules()).map((r) => r.jobId)).toEqual(["j1"]);
    await a.setRule({ ...rule, digest: false }, now);
    expect(await a.listDigestRules()).toEqual([]);
    expect(recipient.dailyCap).toBeNull();
    expect(await a.setRecipientCap(recipient.id, w, 42, now)).toBe(true);
    expect(await a.setRecipientCap(recipient.id, "0xsomeoneelse", 5, now)).toBe(false);
    expect((await a.getRecipient(recipient.id))!.dailyCap).toBe(42);
    const e = await a.claimEmail({ claimKey: "k1", kind: "alert", trigger: "failure", jobId: "j1", runId: "r1", recipientId: recipient.id, email: "ops@example.com", ownerWallet: w, network: "studio", priceWei: null }, now);
    expect(e).toMatchObject({ outcome: "queued", trigger: "failure" });
    expect(await a.claimEmail({ claimKey: "k1", kind: "alert", jobId: "j1", runId: "r1", recipientId: recipient.id, email: "ops@example.com", ownerWallet: w, network: "studio", priceWei: null }, now)).toBeNull();
    await a.finishEmail(e!.id, { outcome: "sent", providerMessageId: "m1" }, now);
    expect(await a.countEmails({ jobId: "j1", since: new Date(0) })).toBe(1);
    expect(await a.countEmails({ jobId: "j1", since: new Date(0), excludeRunId: "r1" })).toBe(0);
    expect(await a.lastEmailAt({ email: "ops@example.com", since: new Date(0) })).toBeInstanceOf(Date);
    expect(await a.lastEmail({ jobId: "j1", kind: "alert", outcomes: ["sent"], since: new Date(0) })).toMatchObject({ id: e!.id, trigger: "failure" });
    const dg = await a.claimEmail({ claimKey: "d1", kind: "digest", trigger: "digest", jobId: "j1", runId: null, recipientId: recipient.id, email: "ops@example.com", ownerWallet: w, network: "studio", priceWei: null }, now);
    expect(dg).toMatchObject({ kind: "digest", trigger: "digest", runId: null });
    expect(await a.suppress("ops@example.com", "unsubscribe", null, now)).toBe(true);
    expect(await a.isSuppressed("ops@example.com")).toBe(true);
    expect(await a.removeRecipient(recipient.id, w, now)).toBe(true);
    expect((await a.getRule("j1"))!.recipientIds).toEqual([]);
  });
});
