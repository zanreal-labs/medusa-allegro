import { AllegroAuthError } from "./auth-error";
import type { PersistedToken } from "./types";

/**
 * Multi-process safe OAuth token handling.
 *
 * ## The race this exists for
 *
 * Allegro ROTATES the refresh token on every use: exchanging refresh token R1
 * returns a new pair (A2, R2) and R1 is dead from then on. In production the
 * Medusa server and the worker are separate processes over one `allegro_auth`
 * row. When each kept its own refresh token in memory, whichever process
 * refreshed second presented a refresh token the first had already burned,
 * got "Invalid refresh token", and stayed broken until it was restarted. On
 * 2026-12-03 that took out every admin push from the server while the worker
 * kept syncing.
 *
 * ## The rules
 *
 * - The refresh token is never held in memory between uses. It is read from the
 *   store at the moment it is exchanged, so a process always presents the one
 *   that is current.
 * - The exchange runs under a cross-process lock. Inside it the stored token is
 *   re-read first: if another process already rotated it, that fresh token is
 *   used and nothing is exchanged.
 * - The new pair is written only if the stored refresh token is still the one
 *   that was exchanged (a conditional write), so a process that somehow raced
 *   past the lock cannot overwrite a newer pair with an older one.
 * - An "invalid refresh token" answer re-reads the stored token once before
 *   failing, which covers a rotation by a process outside the lock (an older
 *   build still running during a deploy).
 *
 * Framework-free on purpose, like the rest of `src/lib/allegro`: the module
 * service supplies the store (Postgres advisory lock plus the `allegro_auth`
 * row), and the tests supply an in-memory one.
 */

/** Refresh this long before the access token's stated expiry. */
export const TOKEN_REFRESH_LEEWAY_MS = 30_000;

/** The stored token, as seen from inside the refresh lock. */
export interface LockedTokenStore {
  /** The token as stored right now. */
  read(): Promise<PersistedToken | undefined>;
  /**
   * Store `next`, but only while the stored refresh token is still
   * `expectedRefreshToken`. Resolves `false`, writing nothing, when it is not.
   */
  write(next: PersistedToken, expectedRefreshToken: string): Promise<boolean>;
}

/** Where the tokens live, and the lock that serialises refreshes across processes. */
export interface AllegroTokenStore {
  /** The token as stored right now, read without the lock. */
  read(): Promise<PersistedToken | undefined>;
  /** Run `work` while holding the cross-process refresh lock. */
  withRefreshLock<T>(work: (locked: LockedTokenStore) => Promise<T>): Promise<T>;
}

/** What `AllegroClient` needs from storage to stay multi-process safe. */
export interface AllegroTokenSource {
  /** The token as stored right now. */
  load(): Promise<PersistedToken | undefined>;
  /**
   * A usable token that is not `staleAccessToken`.
   *
   * Returns another process's fresh token when one is already stored; otherwise
   * calls `exchange` with the refresh token CURRENTLY stored and persists the
   * result.
   */
  refresh(
    staleAccessToken: string | undefined,
    exchange: (refreshToken: string) => Promise<PersistedToken>,
  ): Promise<PersistedToken>;
}

/**
 * Whether a token-endpoint failure means the refresh token itself was refused.
 *
 * Allegro answers a used or revoked refresh token with `invalid_grant` and the
 * description "Invalid refresh token". Both are checked because the code is
 * what the OAuth spec promises and the text is what was actually observed.
 */
export const isInvalidRefreshTokenError = (error: unknown): boolean =>
  error instanceof AllegroAuthError &&
  (error.code === "invalid_grant" || /invalid refresh token/i.test(error.message));

/** Whether a stored access token can still be used without a refresh. */
export const isTokenUsable = (
  token: PersistedToken | undefined,
  now: number = Date.now(),
): token is PersistedToken =>
  Boolean(token?.accessToken) &&
  (token as PersistedToken).expiresAt - now > TOKEN_REFRESH_LEEWAY_MS;

/**
 * A token source over a store, implementing the rules above.
 *
 * `now` is injectable for tests; production passes nothing.
 */
export const createCoordinatedTokenSource = (
  store: AllegroTokenStore,
  now: () => number = Date.now,
): AllegroTokenSource => ({
  load: () => store.read(),
  refresh: (staleAccessToken, exchange) =>
    store.withRefreshLock(async (locked) => {
      const current = await locked.read();
      if (!current) {
        throw new AllegroAuthError(
          "No Allegro connection is stored; connect the account again.",
          "no_credentials",
        );
      }
      // Another process refreshed while this one waited for the lock.
      if (current.accessToken !== staleAccessToken && isTokenUsable(current, now())) {
        return current;
      }
      if (!current.refreshToken) {
        throw new AllegroAuthError(
          "The stored Allegro connection has no refresh token; connect the account again.",
          "no_credentials",
        );
      }

      let used = current.refreshToken;
      let fresh: PersistedToken;
      try {
        fresh = await exchange(used);
      } catch (error) {
        if (!isInvalidRefreshTokenError(error)) {
          throw error;
        }
        // Rotated by someone who did not take this lock. Re-read once: a newer
        // stored pair is either usable as it is, or holds the refresh token to
        // exchange instead. Anything else is a genuinely dead connection.
        const reread = await locked.read();
        if (!reread?.refreshToken || reread.refreshToken === used) {
          throw error;
        }
        if (isTokenUsable(reread, now()) && reread.accessToken !== staleAccessToken) {
          return reread;
        }
        used = reread.refreshToken;
        fresh = await exchange(used);
      }

      const next: PersistedToken = { ...fresh, refreshToken: fresh.refreshToken ?? used };
      const written = await locked.write(next, used);
      if (!written) {
        // A newer pair landed in the meantime. The one in hand is still a valid
        // access token for this call, but the stored pair is the one to keep.
        const latest = await locked.read();
        if (isTokenUsable(latest, now())) {
          return latest;
        }
      }
      return next;
    }),
});
