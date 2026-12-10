import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/jobs/allowlist";
import { getSession } from "@/lib/jobs/auth/session";
import { CALENDAR_DAYS } from "@/lib/jobs/calendar";
import { hasDatabase } from "@/lib/jobs/db";
import { idParam, jsonError, serviceDeps } from "@/lib/jobs/server";

export const dynamic = "force-dynamic";

// The job page's calendar: scheduled runs per UTC day (passed / failed / skipped), oldest first.
// Same visibility as /runs: the owner, an operator, or anyone when the job is public.
//   ?days=1..366   default 365
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!hasDatabase()) return jsonError(503, "DATABASE_URL not configured");
  const id = await idParam(ctx);
  const { repo } = await serviceDeps();
  const j = id ? await repo.getJob(id) : null;
  const viewer = getSession(request)?.wallet;
  if (!j || (!j.public && j.owner !== viewer && !isAdmin(viewer))) return jsonError(404, "job not found");
  const days = Math.min(Math.max(Number(new URL(request.url).searchParams.get("days")) || CALENDAR_DAYS, 1), 366);
  const since = Math.floor(Date.now() / 1000) - days * 86_400;
  return NextResponse.json({ days: await repo.dailyRuns(j.id, since) });
}
