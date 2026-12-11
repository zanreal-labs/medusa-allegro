import { DEFAULT_FEES_SYNC_CRON, resolveFeesSyncSchedule } from "../allegro-fees-sync";

describe("resolveFeesSyncSchedule", () => {
  it("runs hourly by default, off the whole hour", () => {
    expect(resolveFeesSyncSchedule({})).toBe(DEFAULT_FEES_SYNC_CRON);
    expect(DEFAULT_FEES_SYNC_CRON).toBe("17 * * * *");
  });

  it("honours ALLEGRO_FEES_SYNC_CRON, ignoring a blank one", () => {
    expect(resolveFeesSyncSchedule({ ALLEGRO_FEES_SYNC_CRON: "0 */6 * * *" })).toBe("0 */6 * * *");
    expect(resolveFeesSyncSchedule({ ALLEGRO_FEES_SYNC_CRON: "  " })).toBe(DEFAULT_FEES_SYNC_CRON);
  });
});
