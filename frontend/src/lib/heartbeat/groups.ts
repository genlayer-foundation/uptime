// The Heartbeat's check groups (lib/jobs/scoring.ts): which of its checks count toward
// "is the network up", and what each capability is expected to reach. Client-safe. The same
// groups are stored on both Heartbeat jobs (Bradbury, Clarke) and score their dashboards.
//
// Every check of a tick, by its step id: the canary deploy ("canary"), bump ("bump"), the
// no-LLM web fetch ("status", probe f0-status), and the rotating probes by their own ids
// (probes.ts POOL).

import type { CheckGroup } from "@/lib/jobs/types";
import { POOL } from "./probes";
import type { ProbeRecord } from "./types";

export const CORE_STEPS = ["canary", "bump", "status"] as const;

export const HEARTBEAT_GROUPS: CheckGroup[] = [
  { id: "core", name: "Uptime", steps: [...CORE_STEPS], target: 99, headline: true },
  {
    id: "web-llm",
    name: "Web and AI answers",
    steps: ["r1-extract", "r2-answer42", "r3-laws", "r4-rule", "r6-injection", "r9-namesake"],
    target: 95,
    headline: false,
  },
  { id: "summary", name: "Summaries", steps: ["r5-summary"], target: 90, headline: false },
  // Vision is new on the network: tracked, never a colour of its own.
  { id: "vision", name: "Vision (beta)", steps: ["r7-card", "r8-shot"], headline: false },
];

/** What makes each group green, in plain words (the dashboard shows it). */
export const HEARTBEAT_GROUP_NOTES: Record<string, string> = {
  core: "Deploy a contract, write to it and fetch a web page. Green when at least 99% of these went through on the first try that day. This is the network's uptime.",
  "web-llm":
    "Questions answered by the validators' AI models, from memory or from a web page. Green when at least 95% reached agreement on the right answer on the first try.",
  summary: "Validators judge each other's summary of a page instead of comparing exact answers. Green at 90% or more on the first try.",
  vision: "Reading a number from an image and a word from a screenshot. New on the network, so it is tracked without a target.",
};

// Every rotating probe is in exactly one group (test/scoring.test.ts checks it).
export const HEARTBEAT_PROBE_IDS = POOL.map((p) => p.id);

/** A Heartbeat record's check id: its step in the Heartbeat job. Appeals have none. */
export function checkIdOf(r: Pick<ProbeRecord, "kind" | "qid">): string | null {
  switch (r.kind) {
    case "deploy":
      return "canary";
    case "write":
      return "bump";
    case "fetch":
      return "status";
    case "llm":
      return r.qid ?? null;
    default:
      return null;
  }
}
