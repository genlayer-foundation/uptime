"use client";

import { Card, CardBody, CardHeader } from "@/components/ui";
import { levelOf, type DayCount, type Level } from "@/lib/jobs/calendar";
import { DayGrid, Swatch, dateLabel } from "./DayGrid";

// GitHub-style calendar of a job's runs over the last 12 months, for backends without check
// groups (CheckGroups.tsx GroupCalendar is the default). Status colours only; never colour alone:
// the legend names each level and every cell has a tooltip with its counts.

const FILL: Record<Level, string> = {
  none: "var(--surface)",
  skipped: "var(--border-strong)",
  all: "var(--success)",
  some: "var(--warn)",
  few: "var(--danger)",
};
const LEGEND: { level: Level; label: string }[] = [
  { level: "all", label: "All passed" },
  { level: "some", label: "Some failed" },
  { level: "few", label: "Most failed" },
  { level: "skipped", label: "Skipped only" },
  { level: "none", label: "No runs" },
];

function describe(day: string, c: DayCount | undefined): string {
  const date = dateLabel(day);
  if (!c) return `${date}: no runs`;
  const decided = c.passed + c.failed;
  const parts = decided ? [`${c.passed} of ${decided} passed (${((c.passed / decided) * 100).toFixed(decided >= 100 ? 1 : 0)}%)`] : [];
  if (c.skipped) parts.push(`${c.skipped} skipped`);
  return `${date}: ${parts.join(", ")}`;
}

export function RunCalendar({ days, loading, error }: { days: DayCount[] | null; loading: boolean; error: string | null }) {
  const byDay = new Map((days ?? []).map((d) => [d.day, d]));
  const active = (days ?? []).filter((d) => d.passed + d.failed > 0);
  const clean = active.filter((d) => d.failed === 0).length;
  const subtitle = loading
    ? "Loading…"
    : error
      ? error
      : active.length
        ? `${clean} of ${active.length} days with every run passing · last 12 months, UTC`
        : "No runs yet in the last 12 months";

  return (
    <Card>
      <CardHeader title="Every day" subtitle={subtitle} />
      <CardBody>
        <DayGrid
          label={`Daily results for the last 12 months: ${subtitle}`}
          cell={(day) => {
            const c = byDay.get(day);
            const level = levelOf(c);
            return { fill: FILL[level], outline: level === "none", text: describe(day, c) };
          }}
        />
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
          {LEGEND.map((l) => (
            <span key={l.level} className="inline-flex items-center gap-1.5">
              <Swatch fill={FILL[l.level]} outline={l.level === "none"} />
              {l.label}
            </span>
          ))}
        </div>
      </CardBody>
    </Card>
  );
}
