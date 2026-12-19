/** Typed errors raised while configuring or starting the local proxy. */

export type ProxyConfigurationErrorCode =
  | "invalid-host"
  | "invalid-port"
  | "invalid-upstream-url"
  | "invalid-request-limit"
  | "invalid-timeout"
  | "invalid-observability"
  | "invalid-optimization"
  | "invalid-transformation";

/** Raised when proxy configuration is invalid. */
export class ProxyConfigurationError extends Error {
  override readonly name = "ProxyConfigurationError";
  readonly code: ProxyConfigurationErrorCode;

  constructor(code: ProxyConfigurationErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type ProxyStartupErrorCode =
  | "already-started"
  | "address-in-use"
  | "permission-denied"
  | "address-unavailable"
  | "listen-failed";

/** Raised when the proxy cannot start listening. */
export class ProxyStartupError extends Error {
  override readonly name = "ProxyStartupError";
  readonly code: ProxyStartupErrorCode;

  constructor(code: ProxyStartupErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
  }
}
