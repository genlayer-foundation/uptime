import { NextResponse } from "next/server";
import { defaultDeps, runReconcile } from "@/lib/heartbeat/runner";
import { authorized } from "@/lib/heartbeat/auth";
import { hasDatabase } from "@/lib/jobs/db";
import { reconcile } from "@/lib/jobs/executor";
import { executorDeps } from "@/lib/jobs/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function msg(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

// Three reconcilers, independent so one failing never blocks the others: the Bradbury
// Heartbeat's own (lib/heartbeat/store: grading, appeals; response shape unchanged), the Clarke
// Heartbeat's (Postgres only, under `clarke`) and the generic job executor (Postgres), under `jobs`.
export async function GET(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const [heartbeat, clarke, jobs] = await Promise.all([
    runReconcile().catch((e) => ({ error: msg(e) })),
    hasDatabase()
      ? Promise.resolve()
          .then(() => runReconcile(defaultDeps("clarke")))
          .catch((e) => ({ error: msg(e) }))
      : Promise.resolve({ skipped: "DATABASE_URL not configured" }),
    hasDatabase()
      ? executorDeps()
          .then((d) => reconcile({ ...d, budgetMs: 25_000 }))
          .catch((e) => ({ error: msg(e) }))
      : Promise.resolve({ skipped: "DATABASE_URL not configured" }),
  ]);
  return NextResponse.json({ ...heartbeat, clarke, jobs }, { status: "error" in heartbeat ? 500 : 200 });
}
