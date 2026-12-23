import { describe, expect, it } from "vitest";

import { createLatest, problemMessages, validateRange } from "@/modules/public-offer/availability-client";

describe("validateRange (#43)", () => {
  const today = "2026-10-29";
  it("accepts one day and both inclusive ends", () => {
    expect(validateRange("2026-10-29", "2026-10-29", today)).toEqual({ ok: true, from: "2026-10-29", to: "2026-10-29", days: 1 });
    expect(validateRange("2026-10-29", "2026-10-31", today)).toMatchObject({ ok: true, days: 3 });
  });
  it("rejects missing, malformed, reversed, past and too long ranges", () => {
    expect(validateRange("", "2026-11-01", today)).toEqual({ ok: false, problem: "MISSING" });
    expect(validateRange("2026-02-30", "2026-11-01", today)).toEqual({ ok: false, problem: "INVALID" });
    // Impossible dates from the URL (month 13) must be a verdict, never an exception that breaks the page.
    expect(validateRange("2026-13-45", "2026-11-01", today)).toEqual({ ok: false, problem: "INVALID" });
    expect(validateRange("2026-11-01", "9999-99-99", today)).toEqual({ ok: false, problem: "INVALID" });
    expect(validateRange("2026-11-02", "2026-11-01", today)).toEqual({ ok: false, problem: "ORDER" });
    expect(validateRange("2026-10-28", "2026-11-01", today)).toEqual({ ok: false, problem: "PAST" });
    expect(validateRange("2026-10-29", "2027-10-29", today)).toEqual({ ok: false, problem: "TOO_LONG" });
    expect(validateRange("2026-10-29", "2027-10-28", today)).toMatchObject({ ok: true, days: 365 });
  });
});

describe("problemMessages (D-44)", () => {
  it("send the visitor to the calendar and never ask to type a date: the vehicle page has no date fields", () => {
    expect(problemMessages.INVALID).toMatch(/w kalendarzu/);
    for (const message of Object.values(problemMessages)) expect(message).not.toMatch(/RRRR|wpisz/i);
  });
});

describe("createLatest", () => {
  it("lets only the newest ticket write, and invalidate makes all stale", () => {
    const latest = createLatest();
    const first = latest.next();
    const second = latest.next();
    expect(latest.isCurrent(first)).toBe(false);
    expect(latest.isCurrent(second)).toBe(true);
    latest.invalidate();
    expect(latest.isCurrent(second)).toBe(false);
  });
});
