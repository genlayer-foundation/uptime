// The job page's calendar ("GitHub contributions" style): one cell per UTC day, coloured by that
// day's pass rate. Pure and client-safe: the repo, the API, the mock and the component share it.

/** One UTC day of a job's scheduled runs (manual "Run now" runs are not counted). */
export interface DayCount {
  day: string; // YYYY-MM-DD, UTC
  passed: number;
  failed: number;
  skipped: number;
}

export const CALENDAR_DAYS = 365;
const DAY_MS = 86_400_000;

export const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Count runs per UTC day: what the SQL in repo.ts computes, for the memory repo and the mock. */
export function countDays(runs: { startedAtMs: number; pass: boolean | null; skipped: boolean }[]): DayCount[] {
  const m = new Map<string, DayCount>();
  for (const r of runs) {
    const k = dayKey(r.startedAtMs);
    const d = m.get(k) ?? { day: k, passed: 0, failed: 0, skipped: 0 };
    if (r.skipped) d.skipped++;
    else if (r.pass === true) d.passed++;
    else if (r.pass === false) d.failed++;
    else continue; // still running
    m.set(k, d);
  }
  return [...m.values()].sort((a, b) => a.day.localeCompare(b.day));
}

export type Level = "none" | "all" | "some" | "few" | "skipped";

/** A day's status: every run passed, some failed (at least half passed), most failed, or only skipped slots. */
export function levelOf(d: DayCount | undefined): Level {
  if (!d) return "none";
  const decided = d.passed + d.failed;
  if (decided === 0) return d.skipped ? "skipped" : "none";
  return d.failed === 0 ? "all" : d.passed / decided >= 0.5 ? "some" : "few";
}

export interface CalendarCell {
  day: string;
  count?: DayCount;
  future: boolean;
}

/**
 * Columns of 7 days (Sunday on top, as GitHub draws it), oldest first, ending with the week that
 * holds `todayMs`. Days after today are marked `future`.
 */
export function calendarWeeks(counts: DayCount[], todayMs: number, days = CALENDAR_DAYS): CalendarCell[][] {
  const byDay = new Map(counts.map((c) => [c.day, c]));
  const today = Date.parse(`${dayKey(todayMs)}T00:00:00Z`);
  const lastSaturday = today + (6 - new Date(today).getUTCDay()) * DAY_MS;
  const firstSunday = lastSaturday - (Math.ceil(days / 7) * 7 - 1) * DAY_MS;
  const weeks: CalendarCell[][] = [];
  for (let t = firstSunday; t <= lastSaturday; t += DAY_MS) {
    if (new Date(t).getUTCDay() === 0) weeks.push([]);
    const k = dayKey(t);
    weeks[weeks.length - 1].push({ day: k, count: byDay.get(k), future: t > today });
  }
  return weeks;
}
