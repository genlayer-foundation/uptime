import { NextResponse } from "next/server";
import { appealWatchIdle, noteAppealWatch } from "@/lib/heartbeat/appealGate";
import { authorized } from "@/lib/heartbeat/auth";
import { HEARTBEAT_NETS, type HeartbeatNet } from "@/lib/heartbeat/networks";
import { defaultDeps, runAppealWatch } from "@/lib/heartbeat/runner";
import { storeConfigured } from "@/lib/heartbeat/store";
import { hasDatabase } from "@/lib/jobs/db";
import { watchJobAppeals } from "@/lib/jobs/executor";
import { executorDeps } from "@/lib/jobs/server";

export const dynamic = "force-dynamic";
// Longer than the one-minute cron on purpose: consecutive calls overlap, so a
// probe waiting for its appeal is read every few seconds with no gap.
export const maxDuration = 120;

// Every minute: each Heartbeat's appeal watch (lib/heartbeat/runner.ts), Bradbury and Clarke side
// by side. An appeal can only be filed between a decision and its finalization, about a minute on
// Bradbury, so the 10-minute reconcile could never file one. Returns at once unless an appeal-due
// probe (every 5th tick) is still undecided, and without touching the database once a watch has
// found nothing waiting after its network's tick window (lib/heartbeat/appealGate.ts).
// Bradbury's result is the top level of the response, as before; Clarke's is under `clarke`.
async function watch(net: HeartbeatNet): Promise<Record<string, unknown>> {
  if (!storeConfigured(net)) return { skipped: "no Heartbeat store configured" };
  if (appealWatchIdle(Date.now(), net)) return { skipped: "nothing waiting until the next tick" };
  try {
    const out = await runAppealWatch(defaultDeps(net));
    noteAppealWatch(out.waiting, Date.now(), net);
    return { ...out };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

// Jobs with `appealOnFailure` steps (lib/jobs/executor.ts watchJobAppeals): polled every few
// seconds within this call, but only while such a job is active. That is asked of the database at
// most every 10 minutes per instance, so an idle Uptime still lets the database suspend.
const JOBS_CHECK_MS = 10 * 60_000;
const JOBS_POLL_MS = 5_000;
const JOBS_BUDGET_MS = 90_000;
let jobsActive: { value: boolean; at: number } | null = null;

async function watchJobs(): Promise<Record<string, unknown>> {
  if (!hasDatabase()) return { skipped: "DATABASE_URL not configured" };
  try {
    const deps = await executorDeps();
    if (!jobsActive || Date.now() - jobsActive.at > JOBS_CHECK_MS) jobsActive = { value: await deps.repo.appealJobsActive(), at: Date.now() };
    if (!jobsActive.value) return { skipped: "no active job appeals on failure" };
    const t0 = Date.now();
    let watched = 0;
    let appealed = 0;
    for (;;) {
      const r = await watchJobAppeals(deps);
      watched = Math.max(watched, r.watched);
      appealed += r.appealed;
      if (r.watched === 0 || Date.now() - t0 + JOBS_POLL_MS > JOBS_BUDGET_MS) break;
      await new Promise((res) => setTimeout(res, JOBS_POLL_MS));
    }
    return { watched, appealed };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export async function GET(request: Request) {
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const [jobs, bradbury, ...others] = await Promise.all([watchJobs(), ...HEARTBEAT_NETS.map(watch)]);
  const rest = Object.fromEntries(HEARTBEAT_NETS.slice(1).map((n, i) => [n, others[i]]));
  return NextResponse.json({ ...bradbury, ...rest, jobs }, { status: "error" in bradbury ? 500 : 200 });
}
