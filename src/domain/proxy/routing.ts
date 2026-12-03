import type { ServiceAccessMode } from '../configuration/model';

export interface ServiceRoute {
  port: string;
  accessMode: ServiceAccessMode;
  /** Optional human-friendly service name shown on the waiting page. */
  name?: string;
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/u, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePort(value: unknown, hostname: string): string {
  const port = typeof value === 'number' ? String(value) : value;
  if (typeof port !== 'string' || !/^\d+$/u.test(port)) {
    throw new Error(`SERVICE_MAP has an invalid port for ${hostname}`);
  }

  const portNumber = Number(port);
  if (portNumber < 1 || portNumber > 65535) {
    throw new Error(`SERVICE_MAP port for ${hostname} must be between 1 and 65535`);
  }
  return String(portNumber);
}

function validateServiceRoute(value: unknown, hostname: string): ServiceRoute {
  if (!isRecord(value)) {
    return { port: validatePort(value, hostname), accessMode: 'proxy' };
  }

  const accessMode = value.accessMode ?? 'proxy';
  if (accessMode !== 'proxy' && accessMode !== 'ticket') {
    throw new Error(`SERVICE_MAP has an invalid accessMode for ${hostname}`);
  }
  // Name is optional and display-only. Truncate to a safe length; the HTML
  // template escapes it, so no HTML/KV injection is possible.
  const name = typeof value.name === 'string' && value.name.trim()
    ? value.name.trim().slice(0, 60)
    : undefined;
  return {
    port: validatePort(value.port, hostname),
    accessMode,
    ...(name ? { name } : {})
  };
}

export function parseServiceMap(rawServiceMap: string): Map<string, ServiceRoute> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawServiceMap);
  } catch {
    throw new Error('SERVICE_MAP must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('SERVICE_MAP must be a JSON object');
  }

  const services = new Map<string, ServiceRoute>();
  for (const [hostname, value] of Object.entries(parsed)) {
    const normalizedHostname = normalizeHostname(hostname);
    if (!normalizedHostname) throw new Error('SERVICE_MAP contains an empty hostname');
    services.set(normalizedHostname, validateServiceRoute(value, normalizedHostname));
  }
  return services;
}

/**
 * Exact hostname match first, then the '*' wildcard entry. The self-hosted
 * Node gateway registers a single wildcard route per listen port so any
 * Host header (domain or raw server IP) reaches the mapped NAS port.
 */
export function resolveServiceRoute(
  services: Map<string, ServiceRoute>,
  hostname: string
): ServiceRoute | undefined {
  return services.get(hostname) ?? services.get('*');
}

export function requestHostname(request: Request): string {
  return normalizeHostname(new URL(request.url).hostname);
}
