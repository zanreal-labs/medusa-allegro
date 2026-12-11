import { parseMonth, warsawMonthStart } from "../fees/route";

describe("GET /admin/allegro/fees month bounds", () => {
  it("starts a month at Polish midnight, winter and summer", () => {
    expect(warsawMonthStart(2026, 11).toISOString()).toBe("2026-10-31T23:00:00.000Z");
    expect(warsawMonthStart(2026, 7).toISOString()).toBe("2026-06-30T22:00:00.000Z");
    expect(warsawMonthStart(2027, 1).toISOString()).toBe("2026-12-31T23:00:00.000Z");
  });

  it("accepts YYYY-MM only", () => {
    expect(parseMonth("2026-11")).toEqual({ month: 11, year: 2026 });
    expect(parseMonth("2026-13")).toBeUndefined();
    expect(parseMonth("2026-1")).toBeUndefined();
    expect(parseMonth(undefined)).toBeUndefined();
  });
});
