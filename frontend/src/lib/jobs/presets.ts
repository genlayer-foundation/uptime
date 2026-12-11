// Presets are PREFILLED GENERIC JOBS, nothing more: GET /api/presets serves
// them, a UI lets the user edit the example values, and POST /api/jobs
// validates the result like any other job.

import type { Job, Network } from "./types";

export type JobTemplate = Omit<Job, "id" | "owner" | "createdAt" | "paused" | "poolId"> & {
  preset: string;
  title: string;
  description: string;
  // false when a contract the template calls is not deployed on this network,
  // or when only the Foundation can run it
  available: boolean;
  unavailableReason?: string;
  systemOnly?: boolean;
};

// Generic contracts we deploy once per network, each from the build for that
// network's GenVM: contracts/build/<bradbury|studio>/{web_probe,ask,heartbeat}.py (Clarke runs
// the bradbury build).
export interface PresetContracts {
  webprobe: string | null;
  ask: string | null;
  heartbeat: string | null;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
function env(name: string): string | null {
  const v = process.env[name]?.trim();
  return v && ADDRESS.test(v) ? v : null;
}

/**
 * Clarke's copies, from contracts/build/bradbury/ (Clarke runs Bradbury's GenVM), deployed
 * 2026-12-11 by the Claude dev wallet 0xaDFb…b4b2: web_probe tx 0x2f152420…8df4, ask tx
 * 0xbf135ddc…5149. Both are permissionless (records are filed under the caller and a run id).
 * UPTIME_WEBPROBE_CLARKE / UPTIME_ASK_CLARKE override them.
 */
export const CLARKE_PRESET_CONTRACTS = {
  webprobe: "0xC63B7a889ddC13935064D0C29DAC59Fd8BF969fC",
  ask: "0x1c5efADAe12937954d798631B1d7B274Ae6FA88b",
} as const;

export function presetContracts(n: Network): PresetContracts {
  if (n === "clarke") {
    return {
      webprobe: env("UPTIME_WEBPROBE_CLARKE") ?? CLARKE_PRESET_CONTRACTS.webprobe,
      ask: env("UPTIME_ASK_CLARKE") ?? CLARKE_PRESET_CONTRACTS.ask,
      heartbeat: null,
    };
  }
  const N = n === "studio" ? "STUDIO" : "BRADBURY";
  return {
    webprobe: env(`UPTIME_WEBPROBE_${N}`),
    ask: env(`UPTIME_ASK_${N}`),
    heartbeat: n === "bradbury" ? env("HEARTBEAT_CONTRACT") : null,
  };
}

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * ChainHeartbeat (contracts/evm/src/ChainHeartbeat.sol) on the GenLayer Testnet Chain: beats are
 * filed under (sender, jobId), and targets.ts makes the job id this job's own.
 */
export const CHAIN_HEARTBEAT_CONTRACT = "0xa7BB49697291B179c1b25684Cb382FF273bFFFE5";
/** The first ChainHeartbeat, keyed by sender only; retired, and blocked as a target (targets.ts). */
export const CHAIN_HEARTBEAT_V1 = "0x20c5CF9873642fDd50944dd924bC3AbB21BBaF5d";
export const CHAIN_HEARTBEAT_PRESET = "chain-heartbeat";

/** The Testnet Chain Heartbeat's steps: a contract call, then read it back with the chain's state. */
export function chainHeartbeatSteps(): Pick<Job, "steps" | "assertions"> {
  return {
    steps: [
      { id: "beat", kind: "evm-write", contract: CHAIN_HEARTBEAT_CONTRACT, method: "beat(string,uint256)", args: ["{{job_id}}", "{{slot}}"] },
      {
        id: "check", kind: "evm-read", contract: CHAIN_HEARTBEAT_CONTRACT,
        method: "beaten(address,string,uint256) returns (bool)", args: ["{{relayer}}", "{{job_id}}", "{{slot}}"],
      },
    ],
    assertions: [
      { step: "check", path: "value", op: "eq", expected: true },
      { step: "check", path: "blockAgeSec", op: "lt", expected: 120 },
      { step: "beat", path: "inclusionMs", op: "lt", expected: 10_000 },
    ],
  };
}
// Preset contracts file results under the CALLER (our relayer), keyed by run.
const getRun = ["{{relayer}}", "{{job_id}}", "{{run_id}}"];

export function templates(network: Network, c: PresetContracts = presetContracts(network)): JobTemplate[] {
  const need = (addr: string | null, what: string) =>
    addr ? { available: true } : { available: false, unavailableReason: `${what} is not deployed on this network yet` };
  return [
    {
      preset: "heartbeat",
      title: "Example: Bradbury Heartbeat",
      description: "Our own public example job: every hour a canary deploy, a state write, a web fetch and two probes graded on-chain (LLM, web, image) on GenLayer Testnet Bradbury, plus an appeal every 5th hour.",
      name: "Bradbury Heartbeat",
      network: "bradbury",
      schedule: { everyMinutes: 60 },
      steps: [
        { id: "canary", kind: "deploy", preset: "canary", args: ["{{slot}}"] },
        { id: "bump", kind: "write", contract: c.heartbeat ?? ZERO, method: "bump", args: ["{{slot}}"] },
        { id: "status", kind: "write", contract: c.heartbeat ?? ZERO, method: "probe_status", args: ["{{slot}}"] },
        { id: "probe", kind: "write", contract: c.heartbeat ?? ZERO, method: "probe", args: ["{{slot}}", "<rotating probe id>"] },
      ],
      assertions: [],
      public: true,
      systemOnly: true,
      available: false,
      unavailableReason: "Run by the Foundation; its results are public",
    },
    {
      preset: CHAIN_HEARTBEAT_PRESET,
      title: "Testnet Chain Heartbeat",
      description: "Check the GenLayer Testnet Chain, the EVM chain under Bradbury and Clarke: every 5 minutes, call a contract, read the result back, and check that new blocks keep coming and the call lands within 10 seconds.",
      name: "Testnet Chain Heartbeat",
      network: "bradbury",
      schedule: { everyMinutes: 5 },
      ...chainHeartbeatSteps(),
      public: true,
      ...(network === "bradbury" ? { available: true } : { available: false, unavailableReason: "EVM steps run on the GenLayer Testnet Chain, under Bradbury" }),
    },
    {
      preset: "call-evm",
      title: "Call an EVM contract",
      description: "Call a function on any contract on the GenLayer Testnet Chain, yours included, then read a view and assert on it. Signatures are Solidity, e.g. transfer(address,uint256).",
      name: "Call my EVM contract",
      network: "bradbury",
      schedule: { everyMinutes: 60 },
      steps: [
        { id: "call", kind: "evm-write", contract: ZERO, method: "update(uint256)", args: ["{{slot}}"] },
        { id: "check", kind: "evm-read", contract: ZERO, method: "status() returns (uint256)", args: [] },
      ],
      assertions: [{ step: "check", path: "value", op: "exists" }],
      ...(network === "bradbury" ? { available: true } : { available: false, unavailableReason: "EVM steps run on the GenLayer Testnet Chain, under Bradbury" }),
    },
    {
      preset: "check-url",
      title: "Check a URL",
      description: "Validators fetch a page and agree on whether the status matches and the body contains a string.",
      name: "Check https://example.com",
      network,
      schedule: { everyMinutes: 60 },
      steps: [
        { id: "check", kind: "write", contract: c.webprobe ?? ZERO, method: "check_url", args: ["{{job_id}}", "{{run_id}}", "https://example.com", 0, ""] },
        { id: "result", kind: "read", contract: c.webprobe ?? ZERO, method: "get_run", args: getRun },
      ],
      assertions: [{ step: "result", path: "result.ok", op: "eq", expected: true }],
      ...need(c.webprobe, "The WebProbe Intelligent Contract"),
    },
    {
      preset: "check-api",
      title: "Check an API",
      description: "Fetch JSON, take the value at a path and compare it; a tolerance lets prices and counters agree.",
      name: "Check an API",
      network,
      schedule: { everyMinutes: 60 },
      steps: [
        {
          id: "check", kind: "write", contract: c.webprobe ?? ZERO, method: "check_api",
          args: ["{{job_id}}", "{{run_id}}", "https://api.example.com/status", "data.status", "eq", "ok", ""],
        },
        { id: "result", kind: "read", contract: c.webprobe ?? ZERO, method: "get_run", args: getRun },
      ],
      assertions: [{ step: "result", path: "result.ok", op: "eq", expected: true }],
      ...need(c.webprobe, "The WebProbe Intelligent Contract"),
    },
    {
      preset: "ask",
      title: "Ask the web",
      description: "Optionally read a page, ask the validators' LLMs a question, and record their short agreed answer.",
      name: "Ask a question",
      network,
      schedule: { everyMinutes: 60 },
      steps: [
        { id: "ask", kind: "write", contract: c.ask ?? ZERO, method: "ask", args: ["{{job_id}}", "{{run_id}}", "Is https://example.com up? yes or no", "https://example.com"] },
        { id: "result", kind: "read", contract: c.ask ?? ZERO, method: "get_run", args: getRun },
      ],
      assertions: [{ step: "result", path: "answer", op: "eq", expected: "yes" }],
      ...need(c.ask, "The Ask Intelligent Contract"),
    },
    {
      preset: "call-contract",
      title: "Call an Intelligent Contract method",
      description: "Call a write method on any Intelligent Contract, yours included, with any args; then read a view and assert on it.",
      name: "Call my contract",
      network,
      schedule: { everyMinutes: 60 },
      steps: [
        { id: "call", kind: "write", contract: ZERO, method: "update", args: [] },
        { id: "check", kind: "read", contract: ZERO, method: "get_status", args: [] },
      ],
      assertions: [{ step: "check", op: "exists" }],
      available: true,
    },
    {
      preset: "deploy-contract",
      title: "Deploy an Intelligent Contract",
      description: "Deploy an Intelligent Contract on a schedule and record time to ACCEPTED. Starts from our canary; paste your own code instead.",
      name: "Deploy a canary",
      network,
      schedule: { everyMinutes: 60 },
      steps: [{ id: "deploy", kind: "deploy", preset: "canary", args: ["{{slot}}"] }],
      assertions: [{ step: "deploy", path: "address", op: "exists" }],
      available: true,
    },
    {
      preset: "deploy-then-call",
      title: "Deploy every hour, call every 5 minutes",
      description: "Chained steps: one deploys a fresh Intelligent Contract, the other calls it on the latest accepted deploy.",
      name: "Deploy, then call",
      network,
      schedule: { everyMinutes: 60 },
      steps: [
        { id: "deploy", kind: "deploy", preset: "canary", args: ["{{slot}}"] },
        // The canary only has a view; point this at a write method of your own contract.
        { id: "check", kind: "read", contract: "$deploy.address", method: "get_tick", args: [], schedule: { everyMinutes: 5 } },
      ],
      assertions: [{ step: "check", op: "gt", expected: 0 }],
      available: true,
    },
  ];
}
