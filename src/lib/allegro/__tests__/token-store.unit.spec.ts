import { setTimeout as sleep } from "node:timers/promises";
import { AllegroAuthError } from "../auth-error";
import { AllegroClient } from "../client";
import { createCoordinatedTokenSource, isInvalidRefreshTokenError } from "../token-store";
import type { AllegroTokenStore, LockedTokenStore } from "../token-store";
import type { PersistedToken } from "../types";

/**
 * Two processes, one stored token, and an Allegro that rotates refresh tokens.
 *
 * Each `AllegroClient` below stands for one process (the Medusa server, the
 * worker). They share nothing but the store - exactly the production shape - and
 * the fake Allegro behaves like the real one: exchanging a refresh token returns a
 * new pair and kills the old refresh token, and a used one is answered with
 * `invalid_grant` / "Invalid refresh token".
 */

const HOUR = 3_600_000;

/** The `allegro_auth` row plus a mutex standing in for the Postgres advisory lock. */
const sharedStore = (initial: PersistedToken) => {
  let stored: PersistedToken | undefined = { ...initial };
  let tail: Promise<unknown> = Promise.resolve();
  const writes: PersistedToken[] = [];
  const locked: LockedTokenStore = {
    read: () => Promise.resolve(stored ? { ...stored } : undefined),
    write: (next, expected) => {
      if (stored?.refreshToken !== expected) {
        return Promise.resolve(false);
      }
      stored = { ...next };
      writes.push({ ...next });
      return Promise.resolve(true);
    },
  };
  const store: AllegroTokenStore = {
    read: locked.read,
    withRefreshLock: <T>(work: (l: LockedTokenStore) => Promise<T>) => {
      const run = tail.then(() => work(locked));
      tail = run.catch(() => undefined);
      return run;
    },
  };
  return {
    get: () => stored,
    /** A write by something that does not take the lock (an older build mid-deploy). */
    overwrite: (next: PersistedToken) => {
      stored = { ...next };
    },
    store,
    writes,
  };
};

/** A fake Allegro: rotating refresh tokens, and access tokens checked on every call. */
const fakeAllegro = (firstRefreshToken: string, firstAccessToken: string) => {
  let generation = 0;
  let liveRefresh = firstRefreshToken;
  const liveAccess = new Set([firstAccessToken]);
  const exchanged: string[] = [];
  const apiCalls: string[] = [];

  const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes("/auth/oauth/token")) {
      const presented = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
      exchanged.push(presented);
      // A real round trip, so concurrent exchanges genuinely overlap.
      await sleep(5);
      if (presented !== liveRefresh) {
        return Response.json(
          {
            error: "invalid_grant",
            error_description: `Invalid refresh token: ${presented}`,
          },
          { status: 400 },
        );
      }
      generation += 1;
      liveRefresh = `RT${generation}`;
      liveAccess.add(`AT${generation}`);
      return Response.json({
        access_token: `AT${generation}`,
        expires_in: 43_200,
        refresh_token: liveRefresh,
        token_type: "Bearer",
      });
    }
    const bearer = new Headers(init?.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
    apiCalls.push(bearer);
    if (!liveAccess.has(bearer)) {
      return Response.json({ error: "invalid_token" }, { status: 401 });
    }
    return Response.json({ login: "seller" }, { headers: { "content-type": "application/json" } });
  });

  return {
    apiCalls,
    exchanged,
    fetchImpl,
    /** Allegro revoking every access token issued so far (e.g. after a rotation). */
    revokeAccessTokens: () => liveAccess.clear(),
  };
};

const processClient = (
  fetchImpl: ReturnType<typeof fakeAllegro>["fetchImpl"],
  shared: ReturnType<typeof sharedStore>,
  memory: { accessToken: string; expiresAt: number },
) =>
  new AllegroClient({
    accessToken: memory.accessToken,
    accessTokenExpiresAt: memory.expiresAt,
    appName: "TestApp",
    appVersion: "1.0",
    clientId: "cid",
    clientSecret: "sec",
    docsUrl: "https://example.com/docs",
    fetch: fetchImpl as unknown as typeof fetch,
    tokenSource: createCoordinatedTokenSource(shared.store),
    useClientCredentials: false,
  });

describe("two processes sharing one stored token", () => {
  it("refresh concurrently with exactly one exchange, and both succeed", async () => {
    const allegro = fakeAllegro("RT0", "AT0");
    const shared = sharedStore({ accessToken: "AT0", expiresAt: Date.now() - 1000, refreshToken: "RT0" });
    const server = processClient(allegro.fetchImpl, shared, { accessToken: "AT0", expiresAt: Date.now() - 1000 });
    const worker = processClient(allegro.fetchImpl, shared, { accessToken: "AT0", expiresAt: Date.now() - 1000 });

    const [a, b] = await Promise.all([server.me(), worker.me()]);

    expect(a).toEqual({ login: "seller" });
    expect(b).toEqual({ login: "seller" });
    expect(allegro.exchanged).toEqual(["RT0"]);
    expect(shared.get()).toMatchObject({ accessToken: "AT1", refreshToken: "RT1" });
  });

  it("lets the second process adopt the first one's rotation instead of burning a dead token", async () => {
    // The 2026-12-03 incident: the worker refreshed, the server still held RT0.
    const allegro = fakeAllegro("RT0", "AT0");
    const shared = sharedStore({ accessToken: "AT0", expiresAt: Date.now() - 1000, refreshToken: "RT0" });
    const worker = processClient(allegro.fetchImpl, shared, { accessToken: "AT0", expiresAt: Date.now() - 1000 });
    const server = processClient(allegro.fetchImpl, shared, { accessToken: "AT0", expiresAt: Date.now() - 1000 });

    await worker.me();
    await server.me();

    expect(allegro.exchanged).toEqual(["RT0"]);
    expect(allegro.apiCalls).toEqual(["AT1", "AT1"]);
  });

  it("keeps rotating correctly over many alternating refreshes", async () => {
    const allegro = fakeAllegro("RT0", "AT0");
    const shared = sharedStore({ accessToken: "AT0", expiresAt: Date.now() - 1000, refreshToken: "RT0" });
    const server = processClient(allegro.fetchImpl, shared, { accessToken: "AT0", expiresAt: Date.now() - 1000 });
    const worker = processClient(allegro.fetchImpl, shared, { accessToken: "AT0", expiresAt: Date.now() - 1000 });

    for (let round = 0; round < 4; round += 1) {
      // Allegro invalidates the access tokens; each process sees a 401 in turn.
      allegro.revokeAccessTokens();
      await expect(server.me()).resolves.toEqual({ login: "seller" });
      await expect(worker.me()).resolves.toEqual({ login: "seller" });
    }

    // One exchange per round, each with the refresh token current at the time.
    expect(allegro.exchanged).toEqual(["RT0", "RT1", "RT2", "RT3"]);
    expect(shared.get()?.refreshToken).toBe("RT4");
  });

  it("adopts a token another process stored when its own access token gets a 401", async () => {
    const allegro = fakeAllegro("RT0", "AT0");
    const shared = sharedStore({ accessToken: "AT0", expiresAt: Date.now() + HOUR, refreshToken: "RT0" });
    const server = processClient(allegro.fetchImpl, shared, { accessToken: "AT0", expiresAt: Date.now() + HOUR });
    const worker = processClient(allegro.fetchImpl, shared, { accessToken: "AT0", expiresAt: Date.now() + HOUR });

    // The worker rotates; Allegro then refuses AT0, which the server still holds.
    allegro.revokeAccessTokens();
    await worker.me();
    await server.me();

    expect(allegro.exchanged).toEqual(["RT0"]);
    // worker: AT0 refused, refresh, AT1. server: AT0 refused, adopt the stored AT1.
    expect(allegro.apiCalls).toEqual(["AT0", "AT1", "AT0", "AT1"]);
  });

  it("documents the old failure: two clients each caching a refresh token", async () => {
    // What production did before: the second refresh presents a burned token.
    const allegro = fakeAllegro("RT0", "AT0");
    const legacy = () =>
      new AllegroClient({
        accessToken: "AT0",
        accessTokenExpiresAt: Date.now() - 1000,
        appName: "TestApp",
        appVersion: "1.0",
        clientId: "cid",
        clientSecret: "sec",
        docsUrl: "https://example.com/docs",
        fetch: allegro.fetchImpl as unknown as typeof fetch,
        refreshToken: "RT0",
        useClientCredentials: false,
      });

    await legacy().me();
    await expect(legacy().me()).rejects.toBeInstanceOf(AllegroAuthError);
  });
});

describe("createCoordinatedTokenSource", () => {
  const fresh = (n: number): PersistedToken => ({
    accessToken: `AT${n}`,
    expiresAt: Date.now() + HOUR,
    refreshToken: `RT${n}`,
  });

  it("re-reads the stored token once on an invalid refresh token, and uses a newer one", async () => {
    const shared = sharedStore({ accessToken: "AT0", expiresAt: Date.now() - 1000, refreshToken: "RT0" });
    const source = createCoordinatedTokenSource(shared.store);
    const exchange = jest.fn((refreshToken: string) => {
      // Someone outside the lock rotated RT0 a moment before this exchange.
      shared.overwrite(fresh(1));
      return Promise.reject(
        new AllegroAuthError(`Invalid refresh token: ${refreshToken}`, "invalid_grant", 400),
      );
    });

    const token = await source.refresh("AT0", exchange);

    expect(token.accessToken).toBe("AT1");
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it("exchanges the re-read refresh token when the stored access token is unusable", async () => {
    const shared = sharedStore({ accessToken: "AT0", expiresAt: Date.now() - 1000, refreshToken: "RT0" });
    const source = createCoordinatedTokenSource(shared.store);
    const exchange = jest.fn((refreshToken: string) => {
      if (refreshToken === "RT0") {
        shared.overwrite({ ...fresh(1), expiresAt: Date.now() - 1000 });
        return Promise.reject(new AllegroAuthError("Invalid refresh token", "invalid_grant", 400));
      }
      return Promise.resolve(fresh(2));
    });

    const token = await source.refresh("AT0", exchange);

    expect(exchange.mock.calls.map(([rt]) => rt)).toEqual(["RT0", "RT1"]);
    expect(token.accessToken).toBe("AT2");
    expect(shared.get()?.refreshToken).toBe("RT2");
  });

  it("fails after one re-read when the stored token is the one that was refused", async () => {
    const shared = sharedStore({ accessToken: "AT0", expiresAt: Date.now() - 1000, refreshToken: "RT0" });
    const source = createCoordinatedTokenSource(shared.store);
    const exchange = jest.fn(() =>
      Promise.reject(new AllegroAuthError("Invalid refresh token", "invalid_grant", 400)),
    );

    await expect(source.refresh("AT0", exchange)).rejects.toBeInstanceOf(AllegroAuthError);
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it("never overwrites a newer stored pair with the one it exchanged", async () => {
    const shared = sharedStore({ accessToken: "AT0", expiresAt: Date.now() - 1000, refreshToken: "RT0" });
    const source = createCoordinatedTokenSource(shared.store);
    const exchange = jest.fn(() => {
      shared.overwrite(fresh(5));
      return Promise.resolve(fresh(1));
    });

    const token = await source.refresh("AT0", exchange);

    expect(shared.writes).toEqual([]);
    expect(shared.get()?.refreshToken).toBe("RT5");
    expect(token.accessToken).toBe("AT5");
  });

  it("recognises Allegro's invalid refresh token answers", () => {
    expect(isInvalidRefreshTokenError(new AllegroAuthError("x", "invalid_grant", 400))).toBe(true);
    expect(
      isInvalidRefreshTokenError(new AllegroAuthError("Invalid refresh token", "token_request_failed")),
    ).toBe(true);
    expect(isInvalidRefreshTokenError(new AllegroAuthError("boom", "invalid_client", 401))).toBe(false);
    expect(isInvalidRefreshTokenError(new Error("Invalid refresh token"))).toBe(false);
  });
});
