// Anyone's jobs on Clarke: created, gated, funded, run, settled and "Run now" like Bradbury's.
// No chain, no database: fakes and the in-memory repo.
import { describe, expect, it, vi } from "vitest";
import { CHAINS, DEPLOYMENTS, isPaid, poolAddress } from "@/lib/chains";
import type { ChainClient, ChainTx } from "@/lib/jobs/chain";
import { dispatchDue, reconcile, type ExecutorDeps } from "@/lib/jobs/executor";
import { toJob } from "@/lib/jobs/internal";
import { checkManualTx, type Expect } from "@/lib/jobs/manual";
import { approxDepositWei, manualBlocker } from "@/lib/jobs/manualPlan";
import { CLARKE_PRESET_CONTRACTS, presetContracts, templates } from "@/lib/jobs/presets";
import { fundingDecision, settle, type PoolCharger } from "@/lib/jobs/pool/pool";
import { createJob } from "@/lib/jobs/service";
import { validateJobInput } from "@/lib/jobs/spec";
import { callRefusal, presetTargets, stepsRefusal, systemTargets } from "@/lib/jobs/targets";
import { MemoryRepo } from "./memoryRepo";

const BOB = "0x0000000000000000000000000000000000000b0b";
const C1 = "0x1111111111111111111111111111111111111111";
const RELAYER = "0x3333333333333333333333333333333333333333";
const T0 = 1_800_000_000;

const job = (network: string, extra: Record<string, unknown> = {}) => ({
  name: "ping",
  network,
  schedule: { everyMinutes: 5 },
  steps: [{ id: "ping", kind: "write", contract: C1, method: "ping", args: ["{{job_id}}", "{{run_id}}"] }],
  ...extra,
});

function setup() {
  let now = T0;
  const repo = new MemoryRepo(() => now);
  const used: string[] = [];
  let n = 0;
  const client = {
    deployContract: vi.fn(async () => `0xd${++n}` as `0x${string}`),
    writeContract: vi.fn(async () => `0xa${++n}` as `0x${string}`),
    readContract: vi.fn(async () => new Map()),
    getTransaction: vi.fn(
      async (): Promise<ChainTx> => ({ statusName: "ACCEPTED", createdTimestamp: "100", lastVoteTimestamp: "130", numOfRounds: "1" })
    ),
  } satisfies ChainClient;
  const deps: ExecutorDeps = {
    repo,
    gate: { allowlist: new Set(), funding: async () => ({ ok: true }) },
    clientFor: (net) => (used.push(net), client),
    relayerFor: () => RELAYER,
    nowSec: () => now,
    deployPresets: { bradbury: { canary: "# c" }, clarke: { canary: "# c" } },
  };
  return { repo, deps, client, used, setNow: (t: number) => (now = t) };
}

describe("Clarke jobs for everyone", () => {
  it("validates like Bradbury, but keeps EVM steps on Bradbury", () => {
    expect(validateJobInput(job("clarke")).network).toBe("clarke");
    expect(() => validateJobInput(job("nowhere"))).toThrow(/studio, bradbury or clarke/);
    const evm = [{ id: "e", kind: "evm-read", contract: C1, method: "f() returns (bool)", args: [] }];
    expect(() => validateJobInput(job("clarke", { steps: evm }))).toThrow(/Bradbury/);
  });

  it("starts as a funded draft with a pool id, under the same per-network quota", async () => {
    const { deps, repo } = setup();
    const made = await createJob(deps, BOB, job("clarke"));
    if (!made.ok) throw new Error(made.error);
    expect(made.value).toMatchObject({ network: "clarke", state: "draft" });
    expect(toJob(made.value).poolId).toMatch(/^0x[0-9a-f]{64}$/);
    vi.stubEnv("BRADBURY_MAX_JOBS_PER_WALLET", "1");
    try {
      expect(await createJob(deps, BOB, job("clarke"))).toMatchObject({ status: 429, error: expect.stringMatching(/^Clarke quota/) });
      // Counted per network: Bradbury still has room.
      expect((await createJob(deps, BOB, job("bradbury"))).ok).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await repo.countLiveJobs(BOB, "clarke")).toBe(1);
  });

  it("is funded from the same pool contract as Bradbury", () => {
    vi.stubEnv("UPTIME_POOL_BRADBURY", C1);
    try {
      expect(poolAddress("clarke")).toBe(C1);
      expect(poolAddress("bradbury")).toBe(C1);
      expect(poolAddress("studio")).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(isPaid("clarke") && isPaid("bradbury") && !isPaid("studio")).toBe(true);
    expect(DEPLOYMENTS.clarke.genlayerExplorer).toBe("https://scan.clarke.genlayer.com");
    const row = { owner: BOB, network: "clarke" } as never;
    expect(fundingDecision(row, "unconfigured", new Set(), BigInt(1))).toEqual({ ok: false, reason: "Funding on GenLayer Testnet Clarke is not available yet" });
  });

  it("runs on the Clarke client, costs the pool like Bradbury, and skips (sends nothing) while Clarke is closed", async () => {
    const { deps, repo, used, client, setNow } = setup();
    const made = await createJob(deps, BOB, job("clarke"));
    if (!made.ok) throw new Error(made.error);
    await repo.updateJob(made.value.id, { state: "active" });
    const due = made.value.schedules[0].nextDueAt;

    setNow(due);
    const closed = vi.fn(async (n: string) => (n === "clarke" ? "skipped: GenLayer Clarke: epoch 0, GenLayer transactions open at epoch 1" : null));
    await dispatchDue({ ...deps, networkClosed: closed });
    expect(closed).toHaveBeenCalledWith("clarke");
    expect(repo.runs).toHaveLength(1);
    expect(repo.runs[0]).toMatchObject({ state: "SKIPPED", error: expect.stringMatching(/epoch 0/) });
    expect(client.writeContract).not.toHaveBeenCalled();

    setNow(due + 300);
    const priced = { ...deps, networkClosed: async () => null, runCostWei: () => BigInt(5) };
    await dispatchDue(priced);
    expect(used).toContain("clarke");
    expect(client.writeContract).toHaveBeenCalledTimes(1);
    setNow(due + 400);
    await reconcile(priced);
    expect(repo.runs[1].steps[0]).toMatchObject({ status: "ACCEPTED", gasWei: "5" });

    // Settled per network, on the shared pool, above the contract's last settlement id.
    const charge = vi.fn(async () => ({ hash: "0xfeed" as `0x${string}`, outcomes: [{ charged: true }], chargedWei: "5" }));
    const charger: PoolCharger = { lastSettlement: async () => BigInt(7), simulate: async () => undefined, charge };
    expect(await settle(repo, due + 900, { enabled: true, charger: async () => charger })).toMatchObject({ lines: 0 });
    expect(await settle(repo, due + 900, { enabled: true, charger: async () => charger, network: "clarke" })).toMatchObject({
      network: "clarke", lines: 1, charged: 1, onchainId: "8",
    });
    expect(charge).toHaveBeenCalledWith([made.value.poolId], [expect.any(BigInt)], BigInt(8));
  });

  it("offers every template on Clarke but the EVM ones, with Clarke's own WebProbe and Ask", () => {
    const c = presetContracts("clarke");
    expect(c).toEqual({ webprobe: CLARKE_PRESET_CONTRACTS.webprobe, ask: CLARKE_PRESET_CONTRACTS.ask, heartbeat: null });
    const t = templates("clarke", c);
    const avail = Object.fromEntries(t.map((x) => [x.preset, x.available]));
    expect(avail).toMatchObject({ "check-url": true, "check-api": true, ask: true, "call-contract": true, "deploy-contract": true, "chain-heartbeat": false, "call-evm": false });
    expect(t.find((x) => x.preset === "check-url")!.steps[0]).toMatchObject({ contract: CLARKE_PRESET_CONTRACTS.webprobe });
    vi.stubEnv("UPTIME_WEBPROBE_CLARKE", C1);
    try {
      expect(presetContracts("clarke").webprobe).toBe(C1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("guards Clarke's system and preset contracts like Bradbury's", () => {
    const sys = systemTargets({});
    for (const a of Object.values(DEPLOYMENTS.clarke.contracts)) expect(sys.has(a.toLowerCase())).toBe(true);
    const wp = CLARKE_PRESET_CONTRACTS.webprobe;
    expect(presetTargets({}).has(wp.toLowerCase())).toBe(true);
    const step = { id: "w", kind: "write" as const, contract: wp, method: "check_url", args: ["someone-else", "{{run_id}}"] };
    expect(stepsRefusal([step], {})).toMatch(/must be \{\{job_id\}\}/);
    expect(stepsRefusal([{ ...step, args: ["{{job_id}}", "{{run_id}}"] }], {})).toBeNull();
    expect(callRefusal({ id: "j1" }, step, wp, ["j2"], RELAYER, {})).toMatch(/this job's id/);
    expect(callRefusal({ id: "j1" }, step, RELAYER, ["j1"], RELAYER, {})).toMatch(/system contract/);
  });

  it("lets a visitor Run now on Clarke, checked against the genlayer-js 2.x tx shape", () => {
    expect(manualBlocker({ network: "clarke", schedule: { everyMinutes: 60 }, steps: job("clarke").steps as never }, false)).toBeNull();
    expect(approxDepositWei("clarke", 2)).toBe(approxDepositWei("bradbury", 2));
    const e: Expect = { idx: 0, stepId: "ping", kind: "write", to: C1, data: "0xabcd", calldata: "0x", codeHash: null };
    const tx = { sender: BOB, recipient: C1, txData: "0xABCD", createdTimestamp: "100" } as ChainTx;
    expect(checkManualTx(tx, e, BOB, 100, "clarke")).toBeNull();
    expect(checkManualTx({ ...tx, txData: "0xabce" } as ChainTx, e, BOB, 100, "clarke")).toMatch(/not this job's action/);
    expect(checkManualTx(tx, e, RELAYER, 100, "clarke")).toMatch(/not sent by your wallet/);
    expect(CHAINS.clarke.chain.consensusMainContract?.address).toBe(DEPLOYMENTS.clarke.contracts.consensusMain);
  });
});
