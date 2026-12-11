import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/jobs/allowlist";
import { getSession } from "@/lib/jobs/auth/session";
import { CALENDAR_DAYS } from "@/lib/jobs/calendar";
import { hasDatabase } from "@/lib/jobs/db";
import { checkGroupsOf, groupDays, scoreGroups } from "@/lib/jobs/scoring";
import { idParam, jsonError, serviceDeps } from "@/lib/jobs/server";

export const dynamic = "force-dynamic";

// The job page's calendar: scheduled runs per UTC day (passed / failed / skipped), oldest first.
// Same visibility as /runs: the owner, an operator, or anyone when the job is public.
//   ?days=1..366   default 365
// Response: { days: DayCount[],  (unchanged)
//   groups: CheckGroup[]          the job's check groups (the default "All checks" when it has none)
//   groupDays: GroupDay[]         per UTC day, each group's tally and level (lib/jobs/scoring.ts)
//   scores: { "1": GroupScore[], "7": ..., "30": ... }   each group over the last 1, 7 and 30 days }
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!hasDatabase()) return jsonError(503, "DATABASE_URL not configured");
  const id = await idParam(ctx);
  const { repo } = await serviceDeps();
  const j = id ? await repo.getJob(id) : null;
  const viewer = getSession(request)?.wallet;
  if (!j || (!j.public && j.owner !== viewer && !isAdmin(viewer))) return jsonError(404, "job not found");
  const days = Math.min(Math.max(Number(new URL(request.url).searchParams.get("days")) || CALENDAR_DAYS, 1), 366);
  const since = Math.floor(Date.now() / 1000) - days * 86_400;
  const now = Math.floor(Date.now() / 1000);
  const [runDays, checks] = await Promise.all([repo.dailyRuns(j.id, since), repo.dailyChecks(j.id, since)]);
  const groups = checkGroupsOf(j);
  const dayStart = (n: number) => new Date((now - (n - 1) * 86_400) * 1000).toISOString().slice(0, 10);
  const within = (n: number) => checks.filter((c) => (c.day ?? "") >= dayStart(n));
  return NextResponse.json({
    days: runDays,
    groups,
    groupDays: groupDays(groups, checks),
    scores: { "1": scoreGroups(groups, within(1)), "7": scoreGroups(groups, within(7)), "30": scoreGroups(groups, within(30)) },
  });
}
