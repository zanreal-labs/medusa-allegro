import { AllegroAuthError } from "../../../lib/allegro/auth-error";
import { fakeAllegroService, fakeContainer } from "../../__tests__/fixtures";
import { runUnderSyncClaim } from "../run";

const JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyX25hbWUiOiIxMjM0NSJ9.c2lnbmF0dXJlLXBhcnQ";

describe("runUnderSyncClaim: a failed run never logs or stores a token", () => {
  it("redacts the log line, last_error and the rethrown error", async () => {
    const allegro = fakeAllegroService({ client: {} as never });
    const logs: string[] = [];
    const container = fakeContainer({ allegro, logs });
    // Built the way the pre-redaction code saw it: a plain Error whose text quotes
    // the token, as a wrapper around an Allegro answer would.
    const leaky = new Error(`Invalid refresh token: ${JWT}`);

    let rethrown: unknown;
    try {
      await runUnderSyncClaim(container as never, "prices", () => Promise.reject(leaky));
    } catch (error) {
      rethrown = error;
    }

    expect(logs.join("\n")).not.toContain("eyJ");
    expect(logs.join("\n")).toContain("run failed: Invalid refresh token: [redacted]");
    expect(String(allegro.states.get("prices")?.last_error)).not.toContain("eyJ");
    expect((rethrown as Error).message).not.toContain("eyJ");
  });

  it("redacts an auth error at construction", async () => {
    const allegro = fakeAllegroService({ client: {} as never });
    const logs: string[] = [];
    const container = fakeContainer({ allegro, logs });

    await expect(
      runUnderSyncClaim(container as never, "prices", () =>
        Promise.reject(new AllegroAuthError(`Invalid refresh token: ${JWT}`, "invalid_grant", 400)),
      ),
    ).rejects.toBeInstanceOf(AllegroAuthError);

    expect(logs.join("\n")).not.toContain("eyJ");
  });
});
