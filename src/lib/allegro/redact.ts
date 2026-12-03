/**
 * Strip OAuth credentials out of text before it is logged or stored.
 *
 * Allegro's token endpoint echoes the refresh token it refused
 * ("Invalid refresh token: eyJ..."), and that description used to travel
 * verbatim into the error message, the job log and `allegro_sync_state.last_error`.
 * A refresh token is a long-lived credential for the whole seller account, so a log
 * line carrying one is a leak with a shelf life of months.
 *
 * Applied where text leaves this plugin's control: the two error classes redact
 * their own messages, `describeError` redacts whatever it describes, and the sync
 * state writes redact `last_error`. Each pattern errs towards over-redacting: a
 * log line missing an opaque string costs nothing, a log line keeping a token costs
 * the account.
 */

const REDACTED = "[redacted]";

const PATTERNS: readonly [RegExp, string][] = [
  // A JWT, or any JWT-shaped fragment: the base64url of `{"` is `eyJ`. Allegro's
  // access and refresh tokens are both JWTs.
  [/eyJ[A-Za-z0-9_\-.+/=]{8,}/g, REDACTED],
  // `access_token=...`, `"refresh_token": "..."`, `accessToken: ...` and the like,
  // in a form body, a JSON body or a message.
  [
    /((?:access|refresh|id)[_-]?token["']?\s*[:=]\s*["']?)[^"'&\s,;}]+/gi,
    `$1${REDACTED}`,
  ],
  // `Authorization: Bearer ...`.
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`],
  // "Invalid refresh token: <token>", whatever the token looks like.
  [/((?:refresh|access) token:\s*)\S+/gi, `$1${REDACTED}`],
];

/** `text` with every token-looking value replaced by `[redacted]`. */
export const redactSecrets = (text: string): string =>
  PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);

/**
 * A copy of an error body with secrets redacted in every string, for errors that
 * keep the raw Allegro response around.
 */
export const redactBody = <T>(body: T): T => {
  if (typeof body === "string") {
    return redactSecrets(body) as T;
  }
  if (body === null || typeof body !== "object") {
    return body;
  }
  try {
    return JSON.parse(redactSecrets(JSON.stringify(body))) as T;
  } catch {
    return body;
  }
};

/**
 * Redact an error's own message and stack in place, so a caller that rethrows it
 * hands the next logger (Medusa's job runner, for one) nothing to leak.
 */
export const redactErrorInPlace = (error: unknown): void => {
  if (!(error instanceof Error)) {
    return;
  }
  try {
    error.message = redactSecrets(error.message);
    if (typeof error.stack === "string") {
      error.stack = redactSecrets(error.stack);
    }
  } catch {
    // A frozen or exotic error keeps its message; the describe path still redacts.
  }
};
