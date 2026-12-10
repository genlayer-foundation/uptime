"use client";

import { useEffect, useRef, useState } from "react";
import { Card, CardBody, CardHeader } from "@/components/ui";
import { calendarWeeks, levelOf, type DayCount, type Level } from "@/lib/jobs/calendar";

// GitHub-style calendar of a job's last 12 months: one cell per UTC day, coloured by that day's
// status. Status colours only (validated: lightness, chroma, CVD); never colour alone: the legend
// names each level and every cell has a tooltip with its counts. The runs table is the table view.

const CELL = 11;
const GAP = 3; // surface gap between cells
const PITCH = CELL + GAP;
const LEFT = 28; // weekday labels
const TOP = 16; // month labels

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
  const date = new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  if (!c) return `${date}: no runs`;
  const decided = c.passed + c.failed;
  const parts = decided ? [`${c.passed} of ${decided} passed (${((c.passed / decided) * 100).toFixed(decided >= 100 ? 1 : 0)}%)`] : [];
  if (c.skipped) parts.push(`${c.skipped} skipped`);
  return `${date}: ${parts.join(", ")}`;
}

function Swatch({ level }: { level: Level }) {
  return (
    <svg width={CELL} height={CELL} aria-hidden className="shrink-0">
      <rect width={CELL} height={CELL} rx={2} fill={FILL[level]} stroke={level === "none" ? "var(--border)" : "none"} />
    </svg>
  );
}

export function RunCalendar({ days, loading, error }: { days: DayCount[] | null; loading: boolean; error: string | null }) {
  const [now] = useState(() => Date.now());
  const [hover, setHover] = useState<{ x: number; y: number; left: number; text: string } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const weeks = calendarWeeks(days ?? [], now);
  const width = LEFT + weeks.length * PITCH;
  const height = TOP + 7 * PITCH;

  // Small screens: start scrolled to the latest weeks.
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [days]);

  const months: { x: number; label: string }[] = [];
  weeks.forEach((w, i) => {
    const first = w.find((c) => c.day.endsWith("-01"));
    if (first && i < weeks.length - 1) {
      months.push({ x: LEFT + i * PITCH, label: new Date(`${first.day}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", timeZone: "UTC" }) });
    }
  });

  const all = days ?? [];
  const active = all.filter((d) => d.passed + d.failed > 0);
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
        <div ref={scroller} className="relative overflow-x-auto" onMouseLeave={() => setHover(null)}>
          <svg
            width={width}
            height={height}
            role="img"
            aria-label={`Daily results for the last 12 months: ${subtitle}`}
            className="block"
          >
            {months.map((m) => (
              <text key={`${m.x}`} x={m.x} y={10} className="fill-[var(--muted)] text-[10px]">
                {m.label}
              </text>
            ))}
            {["Mon", "Wed", "Fri"].map((d, i) => (
              <text key={d} x={0} y={TOP + (1 + i * 2) * PITCH + CELL - 2} className="fill-[var(--muted)] text-[10px]">
                {d}
              </text>
            ))}
            {weeks.map((w, wi) =>
              w.map((c, di) => {
                if (c.future) return null;
                const x = LEFT + wi * PITCH;
                const y = TOP + di * PITCH;
                const level = levelOf(c.count);
                const text = describe(c.day, c.count);
                return (
                  <g key={c.day}>
                    <rect x={x} y={y} width={CELL} height={CELL} rx={2} fill={FILL[level]} stroke={level === "none" ? "var(--border)" : "none"} />
                    {/* Hit target: the whole pitch, bigger than the mark. */}
                    <rect
                      x={x - GAP / 2}
                      y={y - GAP / 2}
                      width={PITCH}
                      height={PITCH}
                      fill="transparent"
                      onMouseEnter={() => setHover({ x: x + CELL / 2, y, left: x + CELL / 2 - (scroller.current?.scrollLeft ?? 0), text })}
                    >
                      <title>{text}</title>
                    </rect>
                  </g>
                );
              })
            )}
            {hover ? (
              <rect x={hover.x - CELL / 2 - 1} y={hover.y - 1} width={CELL + 2} height={CELL + 2} rx={3} fill="none" stroke="var(--foreground)" strokeWidth={1.5} pointerEvents="none" />
            ) : null}
          </svg>
          {hover ? (
            <div
              className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground shadow-sm"
              style={{ left: hover.left, top: hover.y - 6 }}
            >
              {hover.text}
            </div>
          ) : null}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
          {LEGEND.map((l) => (
            <span key={l.level} className="inline-flex items-center gap-1.5">
              <Swatch level={l.level} />
              {l.label}
            </span>
          ))}
        </div>
      </CardBody>
    </Card>
  );
}
