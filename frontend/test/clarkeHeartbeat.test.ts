// The Clarke Heartbeat: the same hourly checks as Bradbury's, on Clarke, as a system job.
// No chain, no database: fakes and the in-memory repo.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CHAINS, CLARKE } from "@/lib/chains";
import { feesFor } from "@/lib/genlayer/fees";
import { signingKey } from "@/lib/signer";
import { CANARY_SOURCES } from "@/lib/heartbeat/canary";
import { appealWatchIdle, noteAppealWatch, resetAppealGate } from "@/lib/heartbeat/appealGate";
import { CLARKE_HEARTBEAT_CONTRACT, HEARTBEAT_OFFSET_SEC } from "@/lib/heartbeat/networks";
import { MIGRATION_016, MIGRATION_016_SQL } from "@/lib/heartbeat/store-pg";
import { dispatchDue, ensureHeartbeatJob, type ExecutorDeps } from "@/lib/jobs/executor";
import { manualBlocker } from "@/lib/jobs/manualPlan";
import { validateJobInput } from "@/lib/jobs/spec";
import { stepsRefusal } from "@/lib/jobs/targets";
import { MemoryRepo } from "./memoryRepo";

const A = "0x" + "a".repeat(64);
const C = "0x" + "c".repeat(64);
const OWNER = "0x00000000000000000000000000000000000000a1";
const BB = "0x99609545d458cCe960356e41A13DF8A0C63753cB";
const T0 = 1_800_000_000; // a top of the hour (divisible by 3600)

function deps(now: () => number) {
  const repo = new MemoryRepo(now);
  const client = {
    deployContract: vi.fn(),
    writeContract: vi.fn(),
    readContract: vi.fn(),
    getTransaction: vi.fn(async () => ({ statusName: "ACCEPTED" })),
  };
  const d: ExecutorDeps = {
    repo,
    gate: { allowlist: new Set(), funding: async () => ({ ok: true }) },
    clientFor: () => client,
    relayerFor: () => OWNER,
    nowSec: now,
    deployPresets: { bradbury: { canary: "# c" }, clarke: { canary: "# c" } },
  };
  return { repo, d };
}

describe("Clarke network wiring", () => {
  it("signs with RELAYER_KEY_CLARKE, else the Bradbury relayer key", () => {
    expect(signingKey("clarke", { RELAYER_KEY_CLARKE: C, RELAYER_KEY_BRADBURY: A })).toBe(C);
    expect(signingKey("clarke", { RELAYER_KEY_BRADBURY: ` ${A} ` })).toBe(A);
    expect(signingKey("clarke", { RELAYER_KEY_CLARKE: "  " })).toBeNull();
    expect(signingKey("bradbury", { RELAYER_KEY_CLARKE: C })).toBeNull();
  });

  it("pays Bradbury's fee distribution, deploys Bradbury's canary build, links Clarke's explorer", () => {
    expect(feesFor("clarke", {})).toEqual(feesFor("bradbury", {}));
    expect(CANARY_SOURCES.clarke).toBe(CANARY_SOURCES.bradbury);
    expect(CHAINS.clarke.explorerUrl).toBe("https://scan.clarke.genlayer.com");
    // The pool lives on chain 4221's EVM layer, shared with Bradbury.
    expect(CHAINS.clarke.poolRpc).toBe(CHAINS.bradbury.poolRpc);
    expect(CHAINS.clarke.chain.consensusMainContract?.address).toBe(CLARKE.contracts.consensusMain);
  });

  it("refuses writes to the Clarke Heartbeat; its canary is open to a visitor's Run now", () => {
    const steps = [{ id: "w", kind: "write", contract: CLARKE_HEARTBEAT_CONTRACT, method: "bump", args: [1] }];
    // A Clarke job is valid; the guard refuses the system contract it calls.
    expect(validateJobInput({ name: "x", network: "clarke", schedule: { everyMinutes: 60 }, steps }).network).toBe("clarke");
    expect(stepsRefusal(steps as never, {})).toMatch(/system contract/);
    expect(manualBlocker({ network: "clarke", schedule: { everyMinutes: 60 }, steps: [{ id: "c", kind: "deploy", preset: "canary", args: [] }] }, true)).toBeNull();
  });
});

describe("Clarke Heartbeat job", () => {
  afterEach(() => resetAppealGate());

  it("is its own public system job, hourly at :30, next to Bradbury's at :00", async () => {
    let now = T0 + 17;
    const { repo } = deps(() => now);
    const b = await ensureHeartbeatJob(repo, OWNER, BB, now);
    const c = await ensureHeartbeatJob(repo, OWNER, CLARKE_HEARTBEAT_CONTRACT, now, "clarke");
    expect(c!.id).not.toBe(b!.id);
    expect((await ensureHeartbeatJob(repo, OWNER, CLARKE_HEARTBEAT_CONTRACT, now + 60, "clarke"))!.id).toBe(c!.id);
    expect([b!.name, c!.name]).toEqual(["Bradbury Heartbeat", "Clarke Heartbeat"]);
    expect(c!.network).toBe("clarke");
    expect(c!.public && c!.system).toBe(true);
    expect(b!.schedules[0].nextDueAt).toBe(T0 + 3600);
    expect(c!.schedules[0].nextDueAt).toBe(T0 + HEARTBEAT_OFFSET_SEC.clarke);
    expect(c!.steps.find((s) => s.kind === "write")).toMatchObject({ contract: CLARKE_HEARTBEAT_CONTRACT });
    now = T0 + 3599; // just before Bradbury's: lands at :30 of the next hour when created then
    const { repo: r2 } = deps(() => now);
    expect((await ensureHeartbeatJob(r2, OWNER, CLARKE_HEARTBEAT_CONTRACT, now, "clarke"))!.schedules[0].nextDueAt).toBe(T0 + 3600 + 1800);
  });

  it("ticks the Clarke runner for the Clarke job, and a closed overlay skips the run", async () => {
    let now = T0;
    const { repo, d } = deps(() => now);
    const c = await ensureHeartbeatJob(repo, OWNER, CLARKE_HEARTBEAT_CONTRACT, now, "clarke");
    type Tick = { tick: number; probes: { kind: string; txHash?: string }[] } | { skipped: string };
    const tick = vi.fn(async (net: string): Promise<Tick> =>
      net === "clarke" ? { skipped: "skipped: GenLayer Clarke: epoch 0, GenLayer transactions open at epoch 1" } : { tick: 1, probes: [] }
    );
    now = c!.schedules[0].nextDueAt;
    await dispatchDue({ ...d, heartbeatTick: tick });
    expect(tick).toHaveBeenCalledWith("clarke");
    expect(repo.runs).toHaveLength(1);
    expect(repo.runs[0]).toMatchObject({ state: "SKIPPED", error: expect.stringMatching(/epoch 0/) });

    tick.mockImplementation(async () => ({ tick: 4, probes: [{ kind: "deploy", txHash: "0xd1" }] }));
    now += 3600;
    await dispatchDue({ ...d, heartbeatTick: tick });
    expect(repo.runs[1]).toMatchObject({ state: "RUNNING" });
  });

  it("keeps one appeal-watch gate per network, each with its own tick window", () => {
    const at = (h: number, m: number) => Date.UTC(2026, 11, 11, h, m);
    noteAppealWatch(0, at(5, 20)); // Bradbury: past its window, idle until 6:00
    expect(appealWatchIdle(at(5, 40))).toBe(true);
    expect(appealWatchIdle(at(5, 40), "clarke")).toBe(false);
    noteAppealWatch(0, at(5, 35), "clarke"); // inside Clarke's :30-:45 window: nothing remembered
    expect(appealWatchIdle(at(5, 36), "clarke")).toBe(false);
    noteAppealWatch(0, at(5, 50), "clarke"); // past it: idle until 6:30
    expect(appealWatchIdle(at(6, 29), "clarke")).toBe(true);
    expect(appealWatchIdle(at(6, 30), "clarke")).toBe(false);
    expect(appealWatchIdle(at(6, 0))).toBe(false);
  });
});

describe("migration 016 inlined for the store", () => {
  it("matches migrations/016_heartbeat_network.sql, comments aside", () => {
    const strip = (sql: string) =>
      sql.split("\n").map((l) => l.replace(/--.*$/, "").replace(/\s+/g, " ").trim()).filter(Boolean).join(" ");
    const file = readFileSync(path.join(__dirname, "..", "migrations", MIGRATION_016), "utf8");
    expect(strip(MIGRATION_016_SQL)).toBe(strip(file));
  });
});

describe("GET /api/heartbeat?network=", () => {
  it("refuses an unknown network and says Clarke is unconfigured without a database", async () => {
    const keep = { ...process.env };
    try {
      delete process.env.DATABASE_URL;
      process.env.KV_REST_API_URL = "https://kv.invalid";
      process.env.KV_REST_API_TOKEN = "t";
      const { GET } = await import("@/app/api/heartbeat/route");
      expect((await GET(new Request("http://localhost/api/heartbeat?network=asimov"))).status).toBe(400);
      const res = await GET(new Request("http://localhost/api/heartbeat?network=clarke"));
      expect(res.status).toBe(503); // KV is Bradbury's fallback only
      expect((await res.json()).error).toMatch(/Clarke Heartbeat/);
      const demo = await GET(new Request("http://localhost/api/heartbeat?network=clarke&source=demo"));
      if (demo.status === 200) expect((await demo.json()).explorerUrl).toBe("https://scan.clarke.genlayer.com");
    } finally {
      process.env = keep;
    }
  });
});
