import { redactSecrets } from "./redact";

/**
 * An OAuth failure. The message is redacted on construction: the token endpoint
 * echoes the refresh token it refused, and this message reaches logs and the
 * admin's `last_error`.
 */
export class AllegroAuthError extends Error {
  readonly code: string;
  readonly httpStatus?: number;

  constructor(message: string, code: string, httpStatus?: number) {
    super(redactSecrets(message));
    this.name = "AllegroAuthError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}
