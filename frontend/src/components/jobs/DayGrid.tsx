"use client";

import { useEffect, useRef, useState } from "react";
import { calendarWeeks, CALENDAR_DAYS } from "@/lib/jobs/calendar";
import type { GroupLevel } from "@/lib/jobs/scoring";

// The GitHub-style day grid shared by the job calendar (one grid per check group) and the
// Heartbeat dashboard: one cell per UTC day, Sunday on top, oldest week first. Status colours only
// (validated: lightness, chroma, CVD); never colour alone: every cell has a tooltip with its counts,
// and the caller draws a legend that names each level.

export const CELL = 11;
const GAP = 3; // surface gap between cells
const PITCH = CELL + GAP;
const LEFT = 28; // weekday labels
const TOP = 16; // month labels

export interface DayCell {
  fill: string;
  opacity?: number;
  outline?: boolean; // an empty day: drawn as an outline
  text: string; // tooltip
}

export const LEVEL_FILL: Record<GroupLevel, string> = {
  green: "var(--success)",
  amber: "var(--warn)",
  red: "var(--danger)",
  // Tracked groups have no target: one neutral hue, darker = a higher rate (sequential).
  tracked: "var(--muted)",
  none: "var(--surface)",
};

export function dateLabel(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

export function Swatch({ fill, opacity = 1, outline }: { fill: string; opacity?: number; outline?: boolean }) {
  return (
    <svg width={CELL} height={CELL} aria-hidden className="shrink-0">
      <rect width={CELL} height={CELL} rx={2} fill={fill} fillOpacity={opacity} stroke={outline ? "var(--border)" : "none"} />
    </svg>
  );
}

/** A day grid. `cell(day)` styles each past day; `days` sets how far back it reaches. */
export function DayGrid({ cell, label, days = CALENDAR_DAYS, compact }: { cell: (day: string) => DayCell; label: string; days?: number; compact?: boolean }) {
  const [now] = useState(() => Date.now());
  const [hover, setHover] = useState<{ x: number; y: number; left: number; text: string } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const weeks = calendarWeeks([], now, days);
  const width = LEFT + weeks.length * PITCH;
  const top = compact ? 0 : TOP;
  const height = top + 7 * PITCH;

  // Small screens: start scrolled to the latest weeks.
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, []);

  const months: { x: number; label: string }[] = [];
  if (!compact) {
    weeks.forEach((w, i) => {
      const first = w.find((c) => c.day.endsWith("-01"));
      if (first && i < weeks.length - 1) {
        months.push({ x: LEFT + i * PITCH, label: new Date(`${first.day}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", timeZone: "UTC" }) });
      }
    });
  }

  return (
    <div ref={scroller} className="relative overflow-x-auto" onMouseLeave={() => setHover(null)}>
      <svg width={width} height={height} role="img" aria-label={label} className="block">
        {months.map((m) => (
          <text key={`${m.x}`} x={m.x} y={10} className="fill-[var(--muted)] text-[10px]">
            {m.label}
          </text>
        ))}
        {["Mon", "Wed", "Fri"].map((d, i) => (
          <text key={d} x={0} y={top + (1 + i * 2) * PITCH + CELL - 2} className="fill-[var(--muted)] text-[10px]">
            {d}
          </text>
        ))}
        {weeks.map((w, wi) =>
          w.map((c, di) => {
            if (c.future) return null;
            const x = LEFT + wi * PITCH;
            const y = top + di * PITCH;
            const s = cell(c.day);
            return (
              <g key={c.day}>
                <rect x={x} y={y} width={CELL} height={CELL} rx={2} fill={s.fill} fillOpacity={s.opacity ?? 1} stroke={s.outline ? "var(--border)" : "none"} />
                {/* Hit target: the whole pitch, bigger than the mark. */}
                <rect
                  x={x - GAP / 2}
                  y={y - GAP / 2}
                  width={PITCH}
                  height={PITCH}
                  fill="transparent"
                  onMouseEnter={() => setHover({ x: x + CELL / 2, y, left: x + CELL / 2 - (scroller.current?.scrollLeft ?? 0), text: s.text })}
                >
                  <title>{s.text}</title>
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
  );
}
