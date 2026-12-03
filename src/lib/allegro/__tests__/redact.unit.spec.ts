import { AllegroAuthError } from "../auth-error";
import { AllegroClient } from "../client";
import { AllegroApiError, describeError } from "../errors";
import { redactErrorInPlace, redactSecrets } from "../redact";

/** Shaped like Allegro's refresh token: a three-part JWT. */
const JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyX25hbWUiOiIxMjM0NSIsInNjb3BlIjpbImFsbGVncm8iXX0.c2lnbmF0dXJlLXBhcnQtaGVyZQ";

describe("redactSecrets", () => {
  it("removes a JWT wherever it appears", () => {
    expect(redactSecrets(`Invalid refresh token: ${JWT}`)).toBe("Invalid refresh token: [redacted]");
    expect(redactSecrets(`prefix ${JWT} suffix`)).toBe("prefix [redacted] suffix");
  });

  it("removes token fields in form, JSON and message shapes", () => {
    expect(redactSecrets("grant_type=refresh_token&refresh_token=abc123&x=1")).toBe(
      "grant_type=refresh_token&refresh_token=[redacted]&x=1",
    );
    expect(redactSecrets('{"access_token":"opaque-value","expires_in":43200}')).toBe(
      '{"access_token":"[redacted]","expires_in":43200}',
    );
    expect(redactSecrets("refreshToken: opaque")).toBe("refreshToken: [redacted]");
    expect(redactSecrets("Authorization: Bearer opaque.value")).toBe(
      "Authorization: Bearer [redacted]",
    );
    expect(redactSecrets("Invalid refresh token: not-a-jwt")).toBe(
      "Invalid refresh token: [redacted]",
    );
  });

  it("leaves ordinary error text alone", () => {
    const text =
      "Allegro rejected the access token (401) and the refresh token could not be exchanged: token revoked.";
    expect(redactSecrets(text)).toBe(text);
  });
});

describe("no token reaches an error message", () => {
  it("redacts AllegroAuthError, AllegroApiError and describeError", () => {
    expect(new AllegroAuthError(`Invalid refresh token: ${JWT}`, "invalid_grant").message).not.toContain(
      "eyJ",
    );
    const api = new AllegroApiError({
      body: { errors: [{ message: `bad ${JWT}` }] } as never,
      httpStatus: 400,
      message: `bad ${JWT}`,
    });
    expect(api.message).not.toContain("eyJ");
    expect(JSON.stringify(api.raw)).not.toContain("eyJ");
    expect(describeError(new Error(`wrapped: ${JWT}`))).not.toContain("eyJ");
    expect(describeError({ message: JWT })).not.toContain("eyJ");
  });

  it("redacts a rethrown error in place, stack included", () => {
    const error = new Error(`Invalid refresh token: ${JWT}`);
    redactErrorInPlace(error);
    expect(error.message).not.toContain("eyJ");
    expect(error.stack).not.toContain("eyJ");
  });

  it("logs no eyJ when Allegro refuses a refresh token and echoes it back", async () => {
    const fetchImpl = jest.fn((url: string) => {
      if (String(url).includes("/auth/oauth/token")) {
        return Promise.resolve(
          Response.json(
            { error: "invalid_grant", error_description: `Invalid refresh token: ${JWT}` },
            { status: 400 },
          ),
        );
      }
      return Promise.resolve(Response.json({ error: "invalid_token" }, { status: 401 }));
    });
    const client = new AllegroClient({
      accessToken: "STALE",
      accessTokenExpiresAt: Date.now() - 1000,
      appName: "TestApp",
      appVersion: "1.0",
      clientId: "cid",
      clientSecret: "sec",
      docsUrl: "https://example.com/docs",
      fetch: fetchImpl as unknown as typeof fetch,
      refreshToken: JWT,
      useClientCredentials: false,
    });
    const logged: string[] = [];
    const logger = { error: (message: string) => logged.push(message) };

    try {
      await client.me();
      throw new Error("expected me() to throw");
    } catch (error) {
      logger.error(`[allegro-prices] run failed: ${describeError(error)}`);
      logger.error((error as Error).message);
      logger.error(JSON.stringify(error));
      logger.error(String((error as Error).stack));
    }

    expect(logged.join("\n")).not.toContain("eyJ");
    expect(logged[0]).toContain("Invalid refresh token: [redacted]");
  });
});
