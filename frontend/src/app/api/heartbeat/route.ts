import { NextResponse } from "next/server";
import { getContractAddress, heartbeatNetwork } from "@/lib/genlayer/client";
import { DEMO_CONTRACT, demoSnapshot } from "@/lib/heartbeat/demo";
import {
  PRODUCTION_ENDPOINT,
  SOURCE_PARAM,
  resolveSource,
  sourceSwitchAllowed,
  type DataSource,
} from "@/lib/heartbeat/source";
import { isHeartbeatNet, type HeartbeatNet } from "@/lib/heartbeat/networks";
import { storeConfigured, storeFor, type ProbeRecord } from "@/lib/heartbeat/store";
import { groupSummary, latestRun, runsSummary, summarize } from "@/lib/heartbeat/summary";

export const dynamic = "force-dynamic";

const SOURCE_HEADER = "X-Heartbeat-Source";
const PROXY_TIMEOUT_MS = 10_000;

// Dev only (resolveSource returns "local" in any deployed build): forward the
// same query to the public endpoint and pass its JSON through untouched.
async function proxyProduction(url: URL): Promise<NextResponse> {
  const params = new URLSearchParams(url.searchParams);
  params.delete(SOURCE_PARAM);
  const target = `${PRODUCTION_ENDPOINT}?${params}`;
  const host = new URL(PRODUCTION_ENDPOINT).host;
  const fail = (detail: string) =>
    NextResponse.json(
      { error: `Production source (${host}) is unavailable: ${detail}`, source: "production" },
      { status: 502, headers: { [SOURCE_HEADER]: "production" } }
    );
  let res: Response;
  try {
    res = await fetch(target, { cache: "no-store", signal: AbortSignal.timeout(PROXY_TIMEOUT_MS) });
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  if (!res.ok) return fail(`it answered ${res.status}${res.status === 404 ? " (not deployed yet?)" : ""}.`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return fail("it did not return JSON.");
  }
  const out = Array.isArray(body) ? body : { ...(body as object), source: "production" };
  return NextResponse.json(out, { headers: { [SOURCE_HEADER]: "production" } });
}

// Public, read-only. Three shapes:
//   /api/heartbeat?hours=168              summary + hourly series + runs + latest run + recent,
//                                         + the check groups (checkGroups, groups, headline,
//                                         groupDays, failureAppeals, uptimeSide; scoring.ts)
//   /api/heartbeat?hours=168&format=rows  one flat row per probe (Grafana)
//   /api/heartbeat?hours=2160&view=groups the check groups only (the dashboard's calendar)
// Bradbury's by default; &network=clarke serves the Clarke Heartbeat in the same shapes.
export async function GET(request: Request) {
  const url = new URL(request.url);
  const netParam = url.searchParams.get("network") ?? "bradbury";
  if (!isHeartbeatNet(netParam)) {
    return NextResponse.json({ error: "network must be bradbury or clarke" }, { status: 400 });
  }
  const net: HeartbeatNet = netParam;
  const network = heartbeatNetwork(net);
  const source: DataSource = resolveSource(request);
  if (source === "production") return proxyProduction(url);

  const hours = Math.min(Math.max(Number(url.searchParams.get("hours")) || 168, 1), 24 * 90);
  const nowSec = Math.floor(Date.now() / 1000);
  const since = nowSec - hours * 3600;

  let results: ProbeRecord[];
  let pending: ProbeRecord[];
  if (source === "demo") {
    ({ results, pending } = demoSnapshot(since, nowSec));
  } else if (!storeConfigured(net)) {
    // Not configured on this server yet: say so instead of an empty 500.
    return NextResponse.json(
      { error: `${network.name} Heartbeat is not recording on this server yet (no results store configured).` },
      { status: 503 }
    );
  } else {
    try {
      const store = storeFor(net);
      [results, pending] = await Promise.all([store.getResults(since), store.getPending()]);
    } catch (e) {
      // The store is configured but not answering (database down, over its
      // plan quota, tables missing). Readers must be able to tell this from
      // "no data": a fixed body, never the driver's message.
      const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : null;
      console.error("heartbeat store unavailable", code, e instanceof Error ? e.message : String(e));
      return NextResponse.json(
        { error: "database_unavailable", code },
        { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "300" } }
      );
    }
  }
  // Only a dev server labels its responses; the deployed JSON is unchanged.
  const headers = sourceSwitchAllowed() ? { [SOURCE_HEADER]: source } : undefined;

  if (url.searchParams.get("format") === "rows") {
    return NextResponse.json(
      results.map((r) => ({
        time: r.submittedAt * 1000,
        tick: r.tick,
        kind: r.kind,
        type: r.type ?? "",
        probe: r.qid ?? "",
        status: r.status ?? "",
        grade: r.grade ?? "",
        correct: r.grade === "correct" ? 1 : 0,
        injected: r.grade === "injected" ? 1 : 0,
        appeal_outcome: r.outcome ?? "",
        upheld: r.outcome === "upheld" ? 1 : 0,
        latency_sec: r.latencySec ?? null,
        finalized_sec: r.finalizedSec ?? null,
        rounds: r.rounds ?? null,
        votes_agree: r.votes?.agree ?? null,
        votes_disagree: r.votes?.disagree ?? null,
        votes_timeout: r.votes?.timeout ?? null,
        answer: r.answer ?? "",
        tx: r.txHash ?? "",
        error: r.error ?? "",
        appeal_reason: r.appealReason ?? (r.kind === "appeal" ? "benchmark" : ""),
        retried: r.retried ? 1 : 0,
      })),
      { headers }
    );
  }

  if (url.searchParams.get("view") === "groups") {
    return NextResponse.json({ network: network.name, generatedAt: nowSec, hours, ...groupSummary(results, pending) }, { headers });
  }

  return NextResponse.json(
    {
      network: network.name,
      contract: source === "demo" ? DEMO_CONTRACT : (getContractAddress(net) ?? null),
      explorerUrl: network.explorerUrl,
      generatedAt: nowSec,
      hours,
      ...summarize(results),
      pending: pending.length,
      // Per run (one hourly tick = five actions): our misses kept apart from network results.
      runs: runsSummary(results, pending, nowSec),
      latestRun: latestRun(results, pending),
      recent: results.slice(-50).reverse(),
      ...groupSummary(results, pending),
      ...(headers ? { source } : {}),
    },
    { headers }
  );
}
