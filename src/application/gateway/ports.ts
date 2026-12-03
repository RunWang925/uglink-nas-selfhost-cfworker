import type { ProxySession, ProxyTicket } from '../../domain/proxy/model';

export interface ProxySessionService {
  get(port: string): Promise<ProxySession>;
  refresh(port: string): Promise<ProxySession>;
  invalidate(port: string): Promise<void>;
}

export interface ProxyTicketService {
  /**
   * Perform a full UGREEN login handshake (subject to the per-service
   * throttle) and mint a fresh one-time ticket. The returned ticket carries
   * an opaque `reuseState` that callers may cache for later reuse.
   */
  issue(port: string): Promise<ProxyTicket>;
  /**
   * Mint a fresh one-time ticket from a previously cached login state,
   * skipping the password login handshake and the issuance throttle. The
   * returned URL is always newly issued, so its one-time token is unused.
   * Throws when the cached state is invalid/expired; callers should clear the
   * cache and fall back to `issue`.
   */
  issueFromState(port: string, reuseState: string): Promise<ProxyTicket>;
}

/**
 * Per-visitor cache of the last login state so repeat visits from the same
 * device can mint fresh tickets without a fresh UGREENlink login handshake
 * (and without hitting the issuance throttle). What is cached is the login
 * session, never a one-time ticket URL — every reuse issues a brand-new URL.
 */
export interface ProxyTicketReuseService {
  get(visitorId: string, port: string): Promise<string | null>;
  put(visitorId: string, port: string, reuseState: string): Promise<void>;
  clear(visitorId: string, port: string): Promise<void>;
}

export interface ProxyTransport {
  send(request: Request, session: ProxySession): Promise<Response>;
  isSessionExpired(response: Response, session: ProxySession): boolean;
}

export interface GatewayLogger {
  info(event: Record<string, unknown>): void;
  error(event: Record<string, unknown>): void;
}
