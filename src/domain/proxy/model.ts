export interface ProxySession {
  cookie: string;
  origin: string;
  loginOrigin: string;
}

export interface ProxyTicket {
  url: string;
  /**
   * Opaque serialized login state (origin + token + cookies + client
   * identity). Callers cache this per visitor and pass it back to
   * `issueFromState` to mint a fresh one-time ticket without a new password
   * login. Absent when reuse is disabled.
   */
  reuseState?: string;
}

export type ProxyFailureCode =
  | 'invalid_credentials'
  | 'account_locked'
  | 'login_source_blocked'
  | 'account_blocked'
  | 'password_expired'
  | 'otp_required'
  | 'authentication_backoff'
  | 'authentication_timeout'
  | 'authentication_unavailable'
  | 'authentication_failed';
