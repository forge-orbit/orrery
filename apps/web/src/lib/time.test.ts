import { describe, expect, it } from "vitest";
import {
  clockTime,
  formatCompactDateTime,
  formatDateTime,
  formatDeadlineStatus,
  formatDuration,
  formatFullDateTime,
  formatShortDate,
  relativeCountdown,
  relativeTime,
  timeAgo,
  timeLeft,
  timeSince,
} from "./time.ts";

describe("time helpers", () => {
  const base = Date.parse("2026-11-21T12:00:00.000Z");

  it("formats past relative times cleanly and guards invalid dates", () => {
    expect(relativeTime("2026-11-21T11:59:35.000Z", base)).toBe("just now");
    expect(relativeTime("2026-11-21T11:48:00.000Z", base)).toBe("12m ago");
    expect(relativeTime("2026-11-21T09:00:00.000Z", base)).toBe("3h ago");
    expect(relativeTime("2026-11-16T12:00:00.000Z", base)).toBe("5d ago");
    expect(relativeTime("not-a-date", base)).toBe("not-a-date");
  });

  it("formats future and past countdowns", () => {
    expect(relativeCountdown("2026-11-21T12:00:30.000Z", base)).toBe("in < 1m");
    expect(relativeCountdown("2026-11-21T12:25:00.000Z", base)).toBe("in 25m");
    expect(relativeCountdown("2026-11-21T15:00:00.000Z", base)).toBe("in 3h");
    expect(relativeCountdown("2026-11-24T12:00:00.000Z", base)).toBe("in 3d");
    expect(relativeCountdown("2026-11-21T11:45:00.000Z", base)).toBe("15m ago");
    expect(relativeCountdown("invalid", base)).toBe("invalid");
  });

  it("formats remaining deadline time and returns undefined once reached or passed", () => {
    expect(timeLeft("2026-11-21T12:00:30.000Z", base)).toBe("< 1 min");
    expect(timeLeft("2026-11-21T12:01:00.000Z", base)).toBe("1 min");
    expect(timeLeft("2026-11-21T12:59:10.000Z", base)).toBe("59 min");
    expect(timeLeft("2026-11-21T15:00:00.000Z", base)).toBe("3h");
    expect(timeLeft("2026-11-23T12:00:00.000Z", base)).toBe("2d");
    expect(timeLeft("2026-11-21T12:00:00.000Z", base)).toBeUndefined();
    expect(timeLeft("2026-11-21T11:59:59.000Z", base)).toBeUndefined();
    expect(timeLeft("invalid", base)).toBeUndefined();
  });

  it("formats duration-neutral deadline status copy for arbitrary deadlines", () => {
    expect(formatDeadlineStatus("2026-11-21T12:15:00.000Z", base)).toEqual({
      isExpired: false,
      label: "Due in 15 min",
    });
    expect(formatDeadlineStatus("2026-11-21T16:00:00.000Z", base)).toEqual({
      isExpired: false,
      label: "Due in 4h",
    });
    expect(formatDeadlineStatus("2026-11-24T12:00:00.000Z", base)).toEqual({
      isExpired: false,
      label: "Due in 3d",
    });
    expect(formatDeadlineStatus("2026-11-21T12:00:00.000Z", base)).toEqual({
      isExpired: true,
      label: "Deadline passed",
    });
    expect(formatDeadlineStatus("2026-11-21T10:00:00.000Z", base)).toEqual({
      isExpired: true,
      label: "Deadline passed",
    });
    expect(formatDeadlineStatus("invalid", base)).toBeNull();
  });

  it("formats timeAgo and clamps future timestamps to just now", () => {
    expect(timeAgo("2026-11-21T12:05:00.000Z", base)).toBe("just now");
    expect(timeAgo("2026-11-21T11:59:30.000Z", base)).toBe("just now");
    expect(timeAgo("2026-11-21T11:48:00.000Z", base)).toBe("12 min ago");
    expect(timeAgo("2026-11-21T09:00:00.000Z", base)).toBe("3h ago");
    expect(timeAgo("2026-11-19T12:00:00.000Z", base)).toBe("2d ago");
    expect(timeAgo("bad", base)).toBe("bad");
  });

  it("formats timeSince for running elapsed durations", () => {
    expect(timeSince("2026-11-21T12:02:00.000Z", base)).toBe("< 1 min");
    expect(timeSince("2026-11-21T11:59:20.000Z", base)).toBe("< 1 min");
    expect(timeSince("2026-11-21T11:46:00.000Z", base)).toBe("14 min");
    expect(timeSince("2026-11-21T09:00:00.000Z", base)).toBe("3h");
    expect(timeSince("2026-11-19T12:00:00.000Z", base)).toBe("2d");
    expect(timeSince("bad", base)).toBe("bad");
  });

  it("formats clockTime using 24-hour time today and short month/day on prior days", () => {
    const localNoon = new Date(2026, 10, 21, 12, 0, 0).getTime();
    const sameDayMidnight = new Date(2026, 10, 21, 0, 5, 0).toISOString();
    const previousDay = new Date(2026, 10, 20, 23, 55, 0).toISOString();

    expect(clockTime(sameDayMidnight, localNoon)).toBe("00:05");
    expect(clockTime(previousDay, localNoon)).not.toMatch(/^\d{2}:\d{2}$/);
    expect(clockTime("bad", localNoon)).toBe("bad");
  });

  it("formats durations cleanly", () => {
    expect(formatDuration("2026-11-21T11:59:40.000Z", "2026-11-21T12:00:00.000Z")).toBe("< 1m");
    expect(formatDuration("2026-11-21T11:45:00.000Z", "2026-11-21T12:00:00.000Z")).toBe("15m");
    expect(formatDuration("2026-11-21T10:00:00.000Z", "2026-11-21T12:00:00.000Z")).toBe("2h");
    expect(formatDuration("2026-11-21T10:30:00.000Z", "2026-11-21T12:00:00.000Z")).toBe("1h 30m");
    expect(formatDuration("2026-11-21T11:30:00.000Z", null, base)).toBe("30m");
    expect(formatDuration("invalid", null, base)).toBe("—");
    expect(formatDuration("2026-11-21T11:30:00.000Z", "invalid", base)).toBe("—");
  });

  it("returns input verbatim on invalid timestamps in date formatters", () => {
    expect(formatDateTime("bad")).toBe("bad");
    expect(formatCompactDateTime("bad")).toBe("bad");
    expect(formatShortDate("bad")).toBe("bad");
    expect(formatFullDateTime("bad")).toBe("bad");
  });
});
