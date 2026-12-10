// The job page's calendar: counting runs per UTC day, the status of a day, and the week layout.
import { describe, expect, it } from "vitest";
import { calendarWeeks, countDays, levelOf } from "@/lib/jobs/calendar";

const at = (iso: string) => Date.parse(iso);

describe("calendar", () => {
  it("counts runs per UTC day, ignoring runs still in flight", () => {
    const days = countDays([
      { startedAtMs: at("2026-12-09T23:59:00Z"), pass: true, skipped: false },
      { startedAtMs: at("2026-12-10T00:01:00Z"), pass: false, skipped: false },
      { startedAtMs: at("2026-12-10T00:06:00Z"), pass: true, skipped: false },
      { startedAtMs: at("2026-12-10T00:11:00Z"), pass: null, skipped: true },
      { startedAtMs: at("2026-12-10T00:16:00Z"), pass: null, skipped: false },
    ]);
    expect(days).toEqual([
      { day: "2026-12-09", passed: 1, failed: 0, skipped: 0 },
      { day: "2026-12-10", passed: 1, failed: 1, skipped: 1 },
    ]);
  });

  it("a day is all passed, some failed, most failed, skipped only, or empty", () => {
    const d = (passed: number, failed: number, skipped = 0) => ({ day: "x", passed, failed, skipped });
    expect(levelOf(undefined)).toBe("none");
    expect(levelOf(d(288, 0))).toBe("all");
    expect(levelOf(d(287, 1))).toBe("some");
    expect(levelOf(d(1, 1))).toBe("some");
    expect(levelOf(d(1, 2))).toBe("few");
    expect(levelOf(d(0, 0, 3))).toBe("skipped");
  });

  it("lays out whole weeks, Sunday first, ending with this week; later days are future", () => {
    const today = at("2026-12-10T15:00:00Z"); // a Thursday
    const weeks = calendarWeeks([{ day: "2026-12-10", passed: 1, failed: 0, skipped: 0 }], today);
    expect(weeks).toHaveLength(53);
    expect(weeks.every((w) => w.length === 7)).toBe(true);
    expect(new Date(`${weeks[0][0].day}T00:00:00Z`).getUTCDay()).toBe(0);
    const last = weeks[weeks.length - 1];
    expect(last.map((c) => c.day)).toEqual(["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"]);
    expect(last.map((c) => c.future)).toEqual([false, false, false, false, false, true, true]);
    expect(last[4].count).toMatchObject({ passed: 1 });
  });
});
