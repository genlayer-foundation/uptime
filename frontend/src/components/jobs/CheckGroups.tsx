"use client";

import { Activity, CheckCircle2, CircleSlash, TriangleAlert, XCircle, type LucideIcon } from "lucide-react";
import { Badge, Card, CardBody, CardHeader } from "@/components/ui";
import { LEVEL_TONE } from "./levels";

export { LEVEL_TONE };
import { CALENDAR_DAYS } from "@/lib/jobs/calendar";
import { LEVEL_LABEL, rateOf, type GroupDay, type GroupLevel, type GroupScore } from "@/lib/jobs/scoring";
import type { CheckGroup } from "@/lib/jobs/types";
import { DayGrid, LEVEL_FILL, Swatch, dateLabel, type DayCell } from "./DayGrid";

// Check groups (lib/jobs/scoring.ts) on the job page and the Heartbeat dashboard: a score card per
// group, and one calendar row per group. A level always comes with its icon and its name, never
// colour alone; tooltips carry the counts.

const LEVEL_ICON: Record<GroupLevel, LucideIcon> = { green: CheckCircle2, amber: TriangleAlert, red: XCircle, tracked: Activity, none: CircleSlash };

const pct = (r: number | null, digits = 1) => (r === null ? "—" : `${(r * 100).toFixed(r === 1 ? 0 : digits)}%`);
const targetText = (t: number | null | undefined) => (t === null || t === undefined ? "tracked, no target" : `target ${t}%`);

export function LevelBadge({ level }: { level: GroupLevel }) {
  const Icon = LEVEL_ICON[level];
  return (
    <Badge tone={LEVEL_TONE[level]} className="gap-1">
      <Icon className="h-3 w-3" aria-hidden />
      {LEVEL_LABEL[level]}
    </Badge>
  );
}

/** One card per group: first-try rate against its target, the rate after appeals, Uptime's own misses. */
export function GroupScores({ scores, notes, window }: { scores: GroupScore[] | null; notes?: Record<string, string>; window?: string }) {
  if (!scores) return null;
  const ordered = [...scores].sort((a, b) => Number(b.headline) - Number(a.headline));
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {ordered.map((s) => (
        <div key={s.id} className="rounded-lg border border-border p-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-sm font-medium text-foreground">{s.name}</p>
              <p className="text-xs text-muted">{s.headline ? "Counts toward the status" : "Capability"} · {targetText(s.target)}</p>
            </div>
            <LevelBadge level={s.level} />
          </div>
          <p className="mt-3 font-mono text-2xl text-foreground">{pct(s.rate)}</p>
          <p className="text-xs text-muted">
            {s.ok + s.fail ? `${s.ok} of ${s.ok + s.fail} on the first try${window ? `, ${window}` : ""}` : "No network outcome yet"}
          </p>
          <dl className="mt-3 space-y-1 text-xs text-muted">
            {s.appealed > 0 || s.rateAfterAppeal !== s.rate ? (
              <div className="flex justify-between gap-2">
                <dt>After appeals</dt>
                <dd className="font-mono text-foreground">{pct(s.rateAfterAppeal)}</dd>
              </div>
            ) : null}
            {s.ours > 0 ? (
              <div className="flex justify-between gap-2" title="Never sent or never read back by Uptime: not counted in the rate">
                <dt>Uptime-side, not counted</dt>
                <dd className="font-mono text-foreground">{s.ours}</dd>
              </div>
            ) : null}
          </dl>
          {notes?.[s.id] ? <p className="mt-3 border-t border-border pt-3 text-xs leading-relaxed text-muted">{notes[s.id]}</p> : null}
        </div>
      ))}
    </div>
  );
}

function cellFor(g: CheckGroup, d: GroupDay | undefined, day: string): DayCell {
  const t = d?.groups[g.id];
  const date = dateLabel(day);
  if (!t || t.ok + t.fail === 0) {
    const ours = t?.ours ? ` · ${t.ours} Uptime-side, not counted` : "";
    return { fill: LEVEL_FILL.none, outline: true, text: `${date}: no network outcome${ours}` };
  }
  const r = rateOf(t.ok, t.fail)!;
  const parts = [`${t.ok} of ${t.ok + t.fail} on the first try (${pct(r)})`];
  if (t.appealed) parts.push(`after appeals ${pct(rateOf(t.okAfterAppeal, t.failAfterAppeal))}`);
  if (t.ours) parts.push(`${t.ours} Uptime-side, not counted`);
  return {
    fill: LEVEL_FILL[t.level],
    opacity: t.level === "tracked" ? 0.2 + 0.8 * r : 1,
    text: `${date} · ${g.name}: ${LEVEL_LABEL[t.level]} — ${parts.join(" · ")}`,
  };
}

const LEGEND: { level: GroupLevel; label: string; opacity?: number }[] = [
  { level: "green", label: "On target" },
  { level: "amber", label: "Below target" },
  { level: "red", label: "Under 50%" },
  { level: "tracked", label: "Tracked (darker = higher)", opacity: 0.6 },
  { level: "none", label: "No data" },
];

/** One calendar row per check group, by UTC day, coloured by that day's first tries. */
export function GroupCalendar({
  groups,
  days,
  loading,
  error,
  span = CALENDAR_DAYS,
  spanLabel = "last 12 months",
}: {
  groups: CheckGroup[] | null;
  days: GroupDay[] | null;
  loading: boolean;
  error: string | null;
  span?: number;
  spanLabel?: string;
}) {
  const byDay = new Map((days ?? []).map((d) => [d.day, d]));
  const subtitle = loading ? "Loading…" : error ? error : `Each group's first tries per day · ${spanLabel}, UTC`;
  return (
    <Card>
      <CardHeader title="Every day" subtitle={subtitle} />
      <CardBody>
        <div className="space-y-5">
          {(groups ?? []).map((g, i) => {
            const counted = (days ?? []).filter((d) => (d.groups[g.id]?.ok ?? 0) + (d.groups[g.id]?.fail ?? 0) > 0);
            const green = counted.filter((d) => d.groups[g.id].level === "green").length;
            return (
              <div key={g.id}>
                <p className="mb-1.5 flex flex-wrap items-baseline gap-x-3 text-sm">
                  <span className="font-medium text-foreground">{g.name}</span>
                  <span className="text-xs text-muted">
                    {targetText(g.target)}
                    {g.target !== undefined && counted.length ? ` · ${green} of ${counted.length} days on target` : ""}
                  </span>
                </p>
                <DayGrid
                  compact={i > 0}
                  days={span}
                  label={`${g.name}, daily: ${green} of ${counted.length} days on target`}
                  cell={(day) => cellFor(g, byDay.get(day), day)}
                />
              </div>
            );
          })}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
          {LEGEND.map((l) => (
            <span key={l.level} className="inline-flex items-center gap-1.5">
              <Swatch fill={LEVEL_FILL[l.level]} opacity={l.opacity} outline={l.level === "none"} />
              {l.label}
            </span>
          ))}
        </div>
      </CardBody>
    </Card>
  );
}
