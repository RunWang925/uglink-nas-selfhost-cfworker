import { afterEach, expect, it, vi } from 'vitest';
import worker from '../../src/interfaces/http/console/worker';
import type { ConsoleWorkerEnv } from '../../src/interfaces/http/console/environment';
import { getOrCreateSession, saveSession } from '../../src/infrastructure/persistence/console-session';

const origin = 'https://console.example.test';
const token = 'zones-route-token';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function environment(): ConsoleWorkerEnv {
  const values = new Map<string, string>();
  return { SESSION_ENCRYPTION_KEY: 'a'.repeat(43), CONSOLE_SESSIONS: {
    get: async (key: string, type?: string) => { const value = values.get(key) ?? null; return value && type === 'json' ? JSON.parse(value) as unknown : value; },
    put: async (key: string, value: string) => { values.set(key, value); },
    delete: async (key: string) => { values.delete(key); }
  } as ConsoleWorkerEnv['CONSOLE_SESSIONS'] };
}

async function session(env: ConsoleWorkerEnv, connected: boolean) {
  const handle = await getOrCreateSession(new Request(origin), env);
  if (connected) {
    handle.data.cloudflare = { apiToken: token, account: { id: 'account', name: 'Test' }, connectedAt: Date.now() };
    handle.data.target = { accountId: 'account', accountName: 'Test', workerName: 'worker' };
    await saveSession(env, handle);
  }
  return { cookie: `uglink_console_session=${handle.id}` };
}

function zonesRequest(cookie: string) {
  return new Request(`${origin}/api/cloudflare/zones`, { headers: { cookie, origin } });
}

function cfResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

it('returns the account zones sorted by name', async () => {
  const env = environment();
  const { cookie } = await session(env, true);
  const fetchMock = vi.fn(async () => cfResponse({ success: true, result: [
    { id: '2', name: 'ZZZ.example.com', status: 'active' },
    { id: '1', name: 'abc.example.com', status: 'active' }
  ] }));
  vi.stubGlobal('fetch', fetchMock);

  const response = await worker.fetch(zonesRequest(cookie), env);
  expect(response.status).toBe(200);
  const body = await response.json() as { zones: Array<{ name: string }> };
  expect(body.zones.map((zone) => zone.name)).toEqual(['abc.example.com', 'zzz.example.com']);
});

it('degrades to an empty list when the token cannot read zones', async () => {
  const env = environment();
  const { cookie } = await session(env, true);
  vi.stubGlobal('fetch', vi.fn(async () => cfResponse({ success: false, errors: [{ code: 9109 }] }, 403)));

  const response = await worker.fetch(zonesRequest(cookie), env);
  expect(response.status).toBe(200);
  const body = await response.json() as { zones: unknown[] };
  expect(body.zones).toEqual([]);
});

it('returns an empty list when Cloudflare is not connected', async () => {
  const env = environment();
  const { cookie } = await session(env, false);
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);

  const response = await worker.fetch(zonesRequest(cookie), env);
  expect(response.status).toBe(200);
  const body = await response.json() as { zones: unknown[] };
  expect(body.zones).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
});
