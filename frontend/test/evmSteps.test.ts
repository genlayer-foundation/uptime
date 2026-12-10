// EVM steps (GenLayer Testnet Chain): validation, the relayer guards, the executor (inline receipt,
// late receipt through reconcile, revert, gas cap), the chain heartbeat template and Run now.
import { describe, expect, it, vi } from "vitest";
import type { ChainClient } from "@/lib/jobs/chain";
import type { EvmClient, EvmReceipt } from "@/lib/jobs/evm";
import { evmFunction, signs } from "@/lib/jobs/evmAbi";
import { dispatchDue, ensureChainHeartbeatJob, reconcile, toPublicRun, type ExecutorDeps } from "@/lib/jobs/executor";
import type { GateDeps } from "@/lib/jobs/gate";
import { manualBlocker } from "@/lib/jobs/manualPlan";
import { CHAIN_HEARTBEAT_CONTRACT, CHAIN_HEARTBEAT_V1, chainHeartbeatSteps, templates } from "@/lib/jobs/presets";
import { createJob } from "@/lib/jobs/service";
import { validateJobInput } from "@/lib/jobs/spec";
import { callRefusal, stepsRefusal } from "@/lib/jobs/targets";
import type { Step } from "@/lib/jobs/types";
import { MemoryRepo } from "./memoryRepo";

const OWNER = "0x000000000000000000000000000000000000bad1";
const C1 = "0x1111111111111111111111111111111111111111";
const RELAYER = "0x3333333333333333333333333333333333333333";
const POOL = "0x4444444444444444444444444444444444444444";
const T0 = 1_800_000_000;

const ok: EvmReceipt = { status: "success", blockNumber: BigInt(900_001), gasUsed: BigInt(50_000), effectiveGasPrice: BigInt(10_000_000) };

const key = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

function fakeEvm(over: Partial<EvmClient> = {}) {
  const calls: string[] = [];
  const beaten = new Set<string>();
  const evm: EvmClient = {
    read: vi.fn(async ({ method, args }) => {
      calls.push(`read:${method}`);
      return {
        value: beaten.has(key(args)),
        block: { number: BigInt(900_000), timestamp: BigInt(T0 - 3), baseFeePerGas: BigInt(10_000_000) },
      };
    }),
    send: vi.fn(async ({ method, args }) => {
      calls.push(`send:${method}`);
      // beat(jobId, slot) by the relayer → beaten(relayer, jobId, slot)
      beaten.add(key([RELAYER, ...args]));
      return { hash: `0xe${calls.length}` as `0x${string}`, baseFeePerGas: BigInt(10_000_000) };
    }),
    receipt: vi.fn(async () => ok),
    ...over,
  };
  return { evm, calls };
}

function setup(evmOver: Partial<EvmClient> = {}) {
  let now = T0;
  const repo = new MemoryRepo(() => now);
  const gate: GateDeps = { allowlist: new Set(), funding: async () => ({ ok: true }) };
  const { evm, calls } = fakeEvm(evmOver);
  const genlayer = { deployContract: vi.fn(), writeContract: vi.fn(), readContract: vi.fn(), getTransaction: vi.fn() } as unknown as ChainClient;
  const deps: ExecutorDeps = {
    repo, gate, clientFor: () => genlayer, relayerFor: () => RELAYER, evm: () => evm, nowSec: () => now,
    deployPresets: { studio: {}, bradbury: {} },
  };
  return { repo, deps, evm, calls, genlayer, setNow: (t: number) => (now = t) };
}

async function activeJob(deps: ExecutorDeps, repo: MemoryRepo, body: Record<string, unknown>) {
  const made = await createJob(deps, OWNER, body);
  if (!made.ok) throw new Error(`setup: ${made.error}`);
  await repo.updateJob(made.value.id, { state: "active" });
  return made.value;
}

const chainJob = () => ({ name: "chain", network: "bradbury", schedule: { everyMinutes: 5 }, ...chainHeartbeatSteps() });

describe("EVM signatures", () => {
  it("parse writes and reads, and say what is wrong", () => {
    expect(evmFunction("beat(string,uint256)", false).name).toBe("beat");
    expect(evmFunction("beaten(address,string,uint256) returns (bool)", true).stateMutability).toBe("view");
    expect(() => evmFunction("beaten(address) returns (bool)", false)).not.toThrow(); // a write may return
    expect(() => evmFunction("total() view returns (uint256)", false)).toThrow(/view: use an EVM read/);
    expect(() => evmFunction("total()", true)).toThrow(/return types/);
    expect(() => evmFunction("deposit() payable", false)).toThrow(/payable/);
    expect(() => evmFunction("not a signature", false)).toThrow(/Solidity function signature/);
    expect(signs({ kind: "evm-read" })).toBe(false);
    expect(signs({ kind: "evm-write" })).toBe(true);
  });
});

describe("EVM step validation", () => {
  const body = (steps: unknown[], network = "bradbury") => ({ name: "x", network, schedule: { everyMinutes: 5 }, steps });
  it("accepts the chain heartbeat template, and every EVM template validates as a job", () => {
    expect(validateJobInput(chainJob()).steps.map((s) => s.kind)).toEqual(["evm-write", "evm-read"]);
    for (const t of templates("bradbury").filter((t) => t.steps.some((s) => s.kind.startsWith("evm")))) {
      expect(() => validateJobInput({ ...t, steps: t.steps.map((s) => ({ ...s, contract: C1 })) } as never)).not.toThrow();
    }
  });
  it("refuses bad EVM steps", () => {
    const bad = (s: Record<string, unknown>, net?: string) =>
      expect(() => validateJobInput(body([{ id: "a", kind: "evm-write", contract: C1, method: "f(uint256)", args: [], ...s }], net)));
    bad({ contract: "$deploy.address" }).toThrow(/0x address on the GenLayer Testnet Chain/);
    bad({ method: "f" }).toThrow(/Solidity function signature/);
    bad({ kind: "evm-read", method: "f()" }).toThrow(/return types/);
    bad({ value: "1" }).toThrow(/cannot send GEN/);
    bad({}, "studio").toThrow(/use the Bradbury network/);
  });
  it("templates mark EVM presets unavailable off Bradbury", () => {
    const studio = templates("studio").find((t) => t.preset === "chain-heartbeat")!;
    expect(studio.available).toBe(false);
  });
});

describe("EVM calls act as the relayer: the same guards as GenLayer writes", () => {
  const env = { UPTIME_POOL_V2_BRADBURY: POOL };
  const write = (contract: string, args: unknown[] = []): Step => ({ id: "w", kind: "evm-write", contract, method: "f(string,uint256)", args });
  it("never a pool, a consensus contract, the relayer, or the retired ChainHeartbeat", () => {
    expect(stepsRefusal([write(POOL)], env)).toMatch(/system contract/);
    expect(stepsRefusal([write(CHAIN_HEARTBEAT_V1)], env)).toMatch(/system contract/);
    expect(callRefusal({ id: "j" }, write(RELAYER), RELAYER, [], RELAYER, env)).toMatch(/system contract/);
    expect(stepsRefusal([write(C1)], env)).toBeNull();
    // Reads sign nothing.
    expect(stepsRefusal([{ id: "r", kind: "evm-read", contract: POOL, method: "f() returns (uint256)", args: [] }], env)).toBeNull();
  });
  it("ChainHeartbeat beats only under this job's own id", () => {
    expect(stepsRefusal([write(CHAIN_HEARTBEAT_CONTRACT, ["someone-else", "{{slot}}"])], env)).toMatch(/must be \{\{job_id\}\}/);
    expect(stepsRefusal([write(CHAIN_HEARTBEAT_CONTRACT, ["{{job_id}}", "{{slot}}"])], env)).toBeNull();
    expect(callRefusal({ id: "j1" }, write(CHAIN_HEARTBEAT_CONTRACT), CHAIN_HEARTBEAT_CONTRACT, ["j2", BigInt(1)], RELAYER, env)).toMatch(/this job's id/);
  });
});

describe("executor: EVM steps", () => {
  it("the chain heartbeat: call, receipt, read back, assertions — all inside dispatch", async () => {
    const { deps, repo, evm, calls, genlayer } = setup();
    const job = await activeJob(deps, repo, chainJob());
    await dispatchDue(deps);
    expect(calls).toEqual(["send:beat(string,uint256)", "read:beaten(address,string,uint256) returns (bool)"]);
    expect(evm.send).toHaveBeenCalledWith(expect.objectContaining({ address: CHAIN_HEARTBEAT_CONTRACT, args: [job.id, BigInt(T0)] }));
    expect(genlayer.writeContract).not.toHaveBeenCalled();
    const run = toPublicRun(repo.runs[0]);
    expect(run.pass).toBe(true);
    expect(run.steps[0]).toMatchObject({ stepId: "beat", status: "ACCEPTED", txHash: "0xe1", gasGen: "0.0000005" });
    expect(run.steps[0].result).toMatchObject({ block: 900_001, gasUsed: 50_000, gasPriceGwei: 0.01, baseFeeGwei: 0.01 });
    expect(run.steps[1].result).toEqual({ value: true, block: 900_000, blockAgeSec: 3, baseFeeGwei: 0.01 });
  });

  it("a stale chain fails the run on its block age", async () => {
    const { deps, repo } = setup({
      read: async () => ({ value: true, block: { number: BigInt(1), timestamp: BigInt(T0 - 600), baseFeePerGas: null } }),
    });
    await activeJob(deps, repo, chainJob());
    await dispatchDue(deps);
    expect(toPublicRun(repo.runs[0]).pass).toBe(false);
  });

  it("a receipt that is late is picked up by reconcile, which then runs the next step", async () => {
    let mined = false;
    const { deps, repo, calls } = setup({ receipt: async () => (mined ? ok : null) });
    await activeJob(deps, repo, chainJob());
    await dispatchDue(deps);
    expect(repo.runs[0].state).toBe("RUNNING");
    expect(calls).toEqual(["send:beat(string,uint256)"]);
    mined = true;
    await reconcile(deps);
    const run = toPublicRun(repo.runs[0]);
    expect(calls).toHaveLength(2);
    expect(run.steps[0]).toMatchObject({ status: "ACCEPTED" });
    // Inclusion was not measured (> the dispatch wait): the 10 s rule fails the run.
    expect(run.pass).toBe(false);
  });

  it("no receipt for 30 minutes is a TIMEOUT", async () => {
    const { deps, repo, setNow } = setup({ receipt: async () => null });
    await activeJob(deps, repo, chainJob());
    await dispatchDue(deps);
    setNow(T0 + 31 * 60);
    await reconcile(deps);
    expect(toPublicRun(repo.runs[0]).steps[0]).toMatchObject({ status: "TIMEOUT", error: "no receipt after 30 min" });
  });

  it("a revert, a failed send and a missing EVM client each fail the run", async () => {
    const reverted = setup({ receipt: async () => ({ ...ok, status: "reverted" }) });
    await activeJob(reverted.deps, reverted.repo, chainJob());
    await dispatchDue(reverted.deps);
    expect(toPublicRun(reverted.repo.runs[0]).steps[0]).toMatchObject({ status: "ERROR", error: "the call reverted" });

    const capped = setup({ send: async () => { throw new Error("gas estimate 2000000 is above the 1000000 cap for one step"); } });
    await activeJob(capped.deps, capped.repo, chainJob());
    await dispatchDue(capped.deps);
    expect(toPublicRun(capped.repo.runs[0]).steps[0]).toMatchObject({ status: "SUBMIT_FAILED", error: expect.stringMatching(/cap/) });

    const none = setup();
    await activeJob(none.deps, none.repo, chainJob());
    await dispatchDue({ ...none.deps, evm: undefined });
    expect(toPublicRun(none.repo.runs[0]).steps[0]).toMatchObject({ status: "ERROR", error: "EVM steps are not configured on this server" });
  });
});

describe("the Foundation's Testnet Chain Heartbeat job", () => {
  it("is created once, public, every 5 minutes, from the template", async () => {
    const { repo } = setup();
    const a = await ensureChainHeartbeatJob(repo, OWNER, T0);
    const b = await ensureChainHeartbeatJob(repo, OWNER, T0);
    expect(b!.id).toBe(a!.id);
    expect(a).toMatchObject({ system: true, public: true, preset: "chain-heartbeat", network: "bradbury", schedule: { everyMinutes: 5 } });
    expect(a!.steps).toEqual(chainHeartbeatSteps().steps);
    expect(await ensureChainHeartbeatJob(repo, null, T0)).toBeNull();
  });
});

describe("Run now", () => {
  it("is not offered for jobs with EVM steps", () => {
    expect(manualBlocker(validateJobInput(chainJob()), false)).toMatch(/EVM steps/);
  });
});
