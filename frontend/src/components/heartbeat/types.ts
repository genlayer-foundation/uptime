// Client-side view of GET /api/heartbeat. Types are imported (type-only) from
// the backend so the page cannot drift from what the route returns.
import type { ProbeKind, ProbeRecord } from "@/lib/heartbeat/store";
import type { RunsSummary, Stat, UptimeSide, latestRun } from "@/lib/heartbeat/summary";
import type { GroupDay, GroupLevel, GroupScore } from "@/lib/jobs/scoring";
import type { CheckGroup } from "@/lib/jobs/types";
import type { DataSource } from "@/lib/heartbeat/source";
import type { TestType } from "@/lib/heartbeat/probes";

export type { DataSource, ProbeKind, ProbeRecord, RunsSummary, Stat, TestType };
export type LatestRun = NonNullable<ReturnType<typeof latestRun>>;

export type SeriesPoint = { t: number; appeal: Stat } & Record<TestType, Stat>;

export interface HeartbeatData {
  network: string;
  contract: string | null;
  explorerUrl: string;
  generatedAt: number;
  hours: number;
  byKind: Record<ProbeKind, Stat>;
  byType: Record<TestType, Stat>;
  byProbe: Record<string, Stat>;
  appeals: Stat;
  appealsByProbe: Record<string, Stat>;
  series: SeriesPoint[];
  pending: number;
  runs: RunsSummary;
  latestRun: LatestRun | null;
  recent: ProbeRecord[];
  // Check groups (lib/jobs/scoring.ts); absent from deployments before them.
  checkGroups?: CheckGroup[];
  groups?: GroupScore[];
  headline?: GroupLevel;
  groupDays?: GroupDay[];
  failureAppeals?: Stat;
  uptimeSide?: UptimeSide;
  // Present only from a dev server (`next dev`): which source answered.
  source?: DataSource;
}

export const WINDOWS = [
  { label: "24h", hours: 24 },
  { label: "7d", hours: 168 },
  { label: "30d", hours: 720 },
] as const;

/** GET /api/heartbeat?view=groups: the check groups alone (the calendar's longer window). */
export interface HeartbeatGroupsData {
  network: string;
  generatedAt: number;
  hours: number;
  checkGroups: CheckGroup[];
  groups: GroupScore[];
  headline: GroupLevel;
  groupDays: GroupDay[];
  failureAppeals: Stat;
  uptimeSide: UptimeSide;
}
