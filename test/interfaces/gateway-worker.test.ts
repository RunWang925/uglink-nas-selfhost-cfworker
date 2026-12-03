import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import worker from '../../src/interfaces/http/gateway/worker';
import type { GatewayWorkerEnv } from '../../src/interfaces/http/gateway/environment';
import { authAttemptKey, cacheKeys, discoveryCacheKey } from '../../src/infrastructure/ugreen/session-service';

function fakeKv(initialValues: Record<string, string>): {
  namespace: KVNamespace;
  values: Map<string, string>;
} {
  const values = new Map(Object.entries(initialValues));
  return {
    values,
    namespace: {
      async get(key: string) {
        return values.get(key) ?? null;
      },
      async put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream) {
        values.set(key, String(value));
      },
      async delete(key: string) {
        values.delete(key);
      }
    } as KVNamespace
  };
}

function cachedEnvironment(): {
  env: GatewayWorkerEnv;
  values: Map<string, string>;
  keys: { session: string };
} {
  const keys = cacheKeys('stable-client-id', '8317');
  const kv = fakeKv({
    [keys.session]: JSON.stringify({
      cookie: 'ugreen-proxy-token=cached-session',
      origin: 'https://proxy.example.test',
      loginOrigin: 'https://test-device.example.ug.link'
    })
  });
  return {
    keys,
    values: kv.values,
    env: {
      UGLINK_CACHE: kv.namespace,
      UGLINK_ID: 'test-device',
      USERNAME: 'test-user',
      PASSWORD: 'test-password',
      SERVICE_MAP: '{"service.example.com":"8317"}',
      SETUP_MODE: 'false',
      SESSION_NAMESPACE: 'stable-client-id'
    }
  };
}

function ticketEnvironment(): {
  env: GatewayWorkerEnv;
  values: Map<string, string>;
  keys: { session: string };
} {
  const cached = cachedEnvironment();
  cached.values.clear();
  cached.env.SERVICE_MAP = '{"service.example.com":{"port":"8317","accessMode":"ticket"}}';
  return cached;
}

function installSuccessfulLoginFetch(
  publicKey: string,
  proxyResponse: (call: number) => Response
): { fetch: typeof globalThis.fetch; proxyCalls: () => number; loginCalls: () => number } {
  const encodedPublicKey = Buffer.from(publicKey).toString('base64');
  let proxyCallCount = 0;
  let loginCallCount = 0;

  const fetch: typeof globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://proxy.example.test/v1/models') {
      proxyCallCount += 1;
      assert.equal(init?.redirect, 'manual');
      return proxyResponse(proxyCallCount);
    }
    if (url === 'https://api-zh.ugnas.com/api/p2p/v2/ta/nodeInfo/byAlias') {
      return Response.json({ code: 200, data: { alias: 'test-device', relayDomain: 'example.ug.link' } });
    }
    if (url === 'https://test-device.example.ug.link/ugreen/v1/verify/check') {
      return new Response(null, { headers: { 'X-Rsa-Token': encodedPublicKey } });
    }
    if (url === 'https://test-device.example.ug.link/ugreen/v1/verify/login') {
      loginCallCount += 1;
      return new Response(JSON.stringify({
        code: 200,
        data: {
          public_key: encodedPublicKey,
          token: 'temporary-token',
          token_id: 'token-id'
        }
      }));
    }
    if (url.startsWith('https://test-device.example.ug.link/ugreen/v1/gateway/proxy/dockerToken?')) {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('port'), '8317');
      assert.equal(parsed.searchParams.get('token'), 'temporary-token');
      return new Response(JSON.stringify({
        code: 200,
        data: { redirect_url: 'https://proxy.example.test/auth' }
      }));
    }
    if (url === 'https://proxy.example.test/auth') {
      return new Response(null, {
        status: 302,
        headers: { 'Set-Cookie': 'ugreen-proxy-token=fresh-session; Path=/; Secure' }
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  return {
    fetch,
    proxyCalls: () => proxyCallCount,
    loginCalls: () => loginCallCount
  };
}

function installTicketFetch(publicKey: string, options: { uniqueTickets?: boolean } = {}): {
  fetch: typeof globalThis.fetch;
  redirectCalls: () => number;
  loginCalls: () => number;
  dockerCalls: () => number;
  ticketUrl: string;
} {
  const encodedPublicKey = Buffer.from(publicKey).toString('base64');
  const ticketUrl = 'https://test-device.example.ug.link/proxy/ticket?ticket=one-time';
  let redirectCallCount = 0;
  let loginCallCount = 0;
  let dockerCallCount = 0;

  const fetch: typeof globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/desktop/')) return new Response(null, { status: 404 });
    if (url === 'https://api-zh.ugnas.com/api/p2p/v2/ta/nodeInfo/byAlias') {
      return Response.json({ code: 200, data: { alias: 'test-device', relayDomain: 'example.ug.link' } });
    }
    if (url === 'https://test-device.example.ug.link/ugreen/v1/verify/check') {
      return new Response(null, { headers: { 'X-Rsa-Token': encodedPublicKey } });
    }
    if (url === 'https://test-device.example.ug.link/ugreen/v1/verify/login') {
      loginCallCount += 1;
      return Response.json({
        code: 200,
        data: {
          public_key: encodedPublicKey,
          token: 'temporary-token',
          token_id: 'token-id'
        }
      });
    }
    if (url.startsWith('https://test-device.example.ug.link/ugreen/v1/gateway/proxy/dockerToken?')) {
      dockerCallCount += 1;
      const redirectUrl = options.uniqueTickets ? `${ticketUrl}-${dockerCallCount}` : ticketUrl;
      return Response.json({ code: 200, data: { redirect_url: redirectUrl } });
    }
    if (url.startsWith(ticketUrl)) {
      redirectCallCount += 1;
      throw new Error('ticket URL must not be redeemed by the Worker');
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  return {
    fetch,
    redirectCalls: () => redirectCallCount,
    loginCalls: () => loginCallCount,
    dockerCalls: () => dockerCallCount,
    ticketUrl
  };
}

test('application 401 and 403 responses pass through without refreshing UGREEN', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });

  for (const status of [401, 403]) {
    const { env, values, keys } = cachedEnvironment();
    let calls = 0;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      assert.equal(init?.redirect, 'manual');
      return new Response(JSON.stringify({ error: 'application authentication failed' }), {
        status,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const response = await worker.fetch(new Request('https://service.example.com/v1/models'), env);

    assert.equal(response.status, status);
    assert.equal(calls, 1);
    assert.equal(JSON.parse(values.get(keys.session) ?? '').cookie, 'ugreen-proxy-token=cached-session');
  }
});

test('ticket mode serves a launch page without issuing a login for non-navigations', async (context) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('ticket launch page must not start authentication');
  };
  const { env } = ticketEnvironment();

  // An explicit non-navigate Fetch Metadata mode (e.g. cors/embed) still gets
  // the safe launch page. Requests without the header at all are treated as
  // navigations — plain-HTTP gateways never receive Fetch Metadata.
  const response = await worker.fetch(new Request('https://service.example.com/', {
    headers: { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  }), env);

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/html/u);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.match(
    response.headers.get('content-security-policy') ?? '',
    /form-action 'self' https:\/\/\*\.ug\.link https:\/\/\*\.ugdocker\.link/u
  );
  const body = await response.text();
  assert.match(body, /打开服务/u);
  assert.match(body, /action="\/__uglink\/ticket"/u);
  assert.doesNotMatch(body, /<meta name="referrer"/iu);
  assert.equal(calls, 0);
});

test('ticket mode issues a ticket directly on a real navigation GET', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const mocked = installTicketFetch(publicKey);
  globalThis.fetch = mocked.fetch;
  const { env, values, keys } = ticketEnvironment();

  const response = await worker.fetch(new Request('https://service.example.com/', {
    headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }
  }), env);

  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), mocked.ticketUrl);
  assert.equal(mocked.redirectCalls(), 0);
  assert.equal(values.has(keys.session), false);
});

test('ticket mode issues a ticket directly on plain-HTTP GET without Fetch Metadata', async (context) => {
  // Browsers only attach Sec-Fetch-* headers on HTTPS origins. A plain-HTTP
  // gateway (http://ip:port) never sees them, and must still skip the
  // auto-submit card instead of flashing it for a second.
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const mocked = installTicketFetch(publicKey);
  globalThis.fetch = mocked.fetch;
  const { env, values, keys } = ticketEnvironment();

  const response = await worker.fetch(new Request('http://service.example.com/'), env);

  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), mocked.ticketUrl);
  assert.equal(values.has(keys.session), false);
});

test('ticket mode never issues on a speculative prefetch GET', async (context) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('prefetch must not start authentication');
  };
  const { env } = ticketEnvironment();

  const response = await worker.fetch(new Request('https://service.example.com/', {
    headers: { 'Sec-Fetch-Mode': 'prefetch', 'Sec-Fetch-Dest': 'empty' }
  }), env);

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/html/u);
  assert.equal(calls, 0);
});

test('ticket mode issues a ticket only for an explicit same-origin POST', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const mocked = installTicketFetch(publicKey);
  globalThis.fetch = mocked.fetch;
  const { env, values, keys } = ticketEnvironment();

  const response = await worker.fetch(new Request('https://service.example.com/__uglink/ticket', {
    method: 'POST',
    headers: { Origin: 'https://service.example.com' }
  }), env);

  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), mocked.ticketUrl);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(mocked.redirectCalls(), 0);
  assert.equal(values.has(keys.session), false);
});

test('ticket mode reuses login state to mint a FRESH one-time ticket on repeat, and force re-logs in', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const mocked = installTicketFetch(publicKey, { uniqueTickets: true });
  globalThis.fetch = mocked.fetch;
  const { env, values } = ticketEnvironment();
  const headers = { Origin: 'https://service.example.com' };

  const first = await worker.fetch(new Request('https://service.example.com/__uglink/ticket', {
    method: 'POST',
    headers
  }), env);
  assert.equal(first.status, 303);
  const firstUrl = first.headers.get('location');
  assert.equal(firstUrl, `${mocked.ticketUrl}-1`);
  assert.equal(mocked.loginCalls(), 1, 'first visit performs a full login');
  assert.equal(mocked.dockerCalls(), 1);
  const cookie = first.headers.get('set-cookie')?.split(';')[0];
  assert.match(cookie ?? '', /^uglink_v=/u);

  const repeat = await worker.fetch(new Request('https://service.example.com/__uglink/ticket', {
    method: 'POST',
    headers: { ...headers, Cookie: cookie! }
  }), env);
  assert.equal(repeat.status, 303);
  // The whole point of Plan A: a brand-new one-time URL, not the consumed one.
  assert.equal(repeat.headers.get('location'), `${mocked.ticketUrl}-2`);
  assert.notEqual(repeat.headers.get('location'), firstUrl, 'repeat must NOT reuse the consumed URL');
  assert.equal(mocked.loginCalls(), 1, 'repeat must NOT re-login (login state reused)');
  assert.equal(mocked.dockerCalls(), 2, 'repeat mints a fresh ticket via dockerToken');

  // Force bypasses the cached login state and performs a fresh login.
  values.delete(authAttemptKey('stable-client-id', '8317'));
  const forced = await worker.fetch(new Request('https://service.example.com/__uglink/ticket?force=1', {
    method: 'POST',
    headers: { ...headers, Cookie: cookie! }
  }), env);
  assert.equal(forced.status, 303);
  assert.equal(mocked.loginCalls(), 2, 'force must perform a fresh login');
});

test('ticket mode recovers by re-logging in when the cached login state is invalid', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const mocked = installTicketFetch(publicKey, { uniqueTickets: true });
  globalThis.fetch = mocked.fetch;
  const { env, values } = ticketEnvironment();
  const headers = { Origin: 'https://service.example.com' };

  const first = await worker.fetch(new Request('https://service.example.com/__uglink/ticket', {
    method: 'POST',
    headers
  }), env);
  assert.equal(first.status, 303);
  const cookie = first.headers.get('set-cookie')?.split(';')[0];

  // Corrupt the cached login state and clear the throttle lock so re-login
  // is allowed immediately.
  const visitorId = cookie!.split('=')[1];
  values.set(`uglink:ticket-reuse:v2:stable-client-id:${visitorId}:8317`, 'not-json');
  values.delete(authAttemptKey('stable-client-id', '8317'));

  const recovered = await worker.fetch(new Request('https://service.example.com/__uglink/ticket', {
    method: 'POST',
    headers: { ...headers, Cookie: cookie! }
  }), env);
  assert.equal(recovered.status, 303);
  assert.equal(mocked.loginCalls(), 2, 'invalid cached state must trigger a fresh login');
  const stored = values.get(`uglink:ticket-reuse:v2:stable-client-id:${visitorId}:8317`);
  assert.ok(stored && stored !== 'not-json', 'cached state must be replaced with fresh login state');
});

test('ticket backoff page shows the configured service name and new retry cadence', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  // A backoff is triggered before any network call, so fetch must not be used.
  globalThis.fetch = async () => {
    throw new Error('backoff must not contact UGREENlink');
  };
  const { env, values } = ticketEnvironment();
  env.SERVICE_MAP = '{"service.example.com":{"port":"8317","accessMode":"ticket","name":"OpenList 网盘"}}';
  values.set(authAttemptKey('stable-client-id', '8317'), 'another-attempt');

  const response = await worker.fetch(new Request('https://service.example.com/__uglink/ticket', {
    method: 'POST',
    headers: { Origin: 'https://service.example.com' }
  }), env);

  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-uglink-error'), 'authentication_backoff');
  const html = await response.text();
  assert.match(html, /OpenList 网盘/u, 'configured name must be shown');
  assert.match(html, /service\.example\.com/u, 'domain must be shown');
  assert.match(html, /data-auto-retry-delay="60"/u, 'retry interval must be 60s');
  assert.match(html, /data-auto-retry-max="5"/u, 'retry cap must be 5');
  assert.match(html, /你的绿联 NAS · 安全跳转/u, 'brand header must be present');
  assert.doesNotMatch(html, />打开服务</u, 'backoff page must not show a manual button');
  assert.doesNotMatch(html, /强制重新签发/u, 'backoff page must not show the reuse/force hint');

  // The countdown script must branch on data-auto-retry-delay BEFORE looking
  // for .error. A backoff page has no .error element; if the .error check came
  // first it would submit immediately and the 60s counter would never move.
  const scriptResponse = await worker.fetch(
    new Request('https://service.example.com/__uglink/ticket.js'), env
  );
  const script = await scriptResponse.text();
  const retryBranch = script.indexOf('form.dataset.autoRetryDelay');
  const errorCheck = script.indexOf('document.querySelector(".error")');
  assert.ok(retryBranch > -1 && errorCheck > -1, 'script must contain both branches');
  assert.ok(retryBranch < errorCheck, 'countdown branch must be checked before .error');
});

test('ticket backoff page omits the name row when no service name is configured', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => {
    throw new Error('backoff must not contact UGREENlink');
  };
  const { env, values } = ticketEnvironment();
  values.set(authAttemptKey('stable-client-id', '8317'), 'another-attempt');

  const response = await worker.fetch(new Request('https://service.example.com/__uglink/ticket', {
    method: 'POST',
    headers: { Origin: 'https://service.example.com' }
  }), env);

  const html = await response.text();
  assert.equal(response.status, 503);
  assert.match(html, /service\.example\.com/u, 'domain must still be shown');
  assert.match(html, /<span class="svc-mode">绿联跳转<\/span>/u);
  assert.equal(html.includes('class="svc-name"'), false, 'no empty name row when name is absent');
});

test('ticket failure page shows the new copy, single retry button and no reuse hint', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  // A failing login makes ticket issuance surface a failure page (502).
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === 'https://api-zh.ugnas.com/api/p2p/v2/ta/nodeInfo/byAlias') {
      return Response.json({ code: 200, data: { alias: 'test-device', relayDomain: 'example.ug.link' } });
    }
    if (url === 'https://test-device.example.ug.link/ugreen/v1/verify/check') {
      return new Response(null, { status: 500 });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const { env } = ticketEnvironment();

  const response = await worker.fetch(new Request('https://service.example.com/__uglink/ticket', {
    method: 'POST',
    headers: { Origin: 'https://service.example.com' }
  }), env);

  assert.equal(response.status, 502);
  const html = await response.text();
  assert.match(html, /暂时无法打开服务/u, 'failure title');
  assert.match(html, /多次自动重试仍未成功，可能是绿联登录仍在冷却。/u, 'failure lead');
  assert.match(html, />重试打开</u, 'single retry button');
  assert.doesNotMatch(html, />打开服务</u, 'no generic 打开服务 button on failure');
  assert.doesNotMatch(html, /强制重新签发/u, 'no force/reuse hint on failure');
  assert.match(html, /你的绿联 NAS · 安全跳转/u, 'brand header still present');
});

test('ticket mode does not issue a ticket from GET or a cross-origin POST', async (context) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('ticket mode must reject unapproved issuance attempts');
  };
  const { env } = ticketEnvironment();

  const getResponse = await worker.fetch(
    new Request('https://service.example.com/__uglink/ticket'),
    env
  );
  const crossOriginResponse = await worker.fetch(
    new Request('https://service.example.com/__uglink/ticket', {
      method: 'POST',
      headers: { Origin: 'https://evil.example.test' }
    }),
    env
  );
  const nullOriginResponse = await worker.fetch(
    new Request('https://service.example.com/__uglink/ticket', {
      method: 'POST',
      headers: { Origin: 'null' }
    }),
    env
  );
  const headerlessResponse = await worker.fetch(
    new Request('https://service.example.com/__uglink/ticket', {
      method: 'POST'
    }),
    env
  );

  assert.equal(getResponse.status, 405);
  assert.equal(getResponse.headers.get('allow'), 'POST');
  assert.equal(crossOriginResponse.status, 403);
  assert.equal(crossOriginResponse.headers.get('x-uglink-error'), 'invalid_origin');
  assert.match(await crossOriginResponse.text(), /请求来源校验失败/u);
  assert.equal(nullOriginResponse.status, 403);
  assert.equal(nullOriginResponse.headers.get('x-uglink-error'), 'invalid_origin');
  assert.equal(headerlessResponse.status, 403);
  assert.equal(headerlessResponse.headers.get('x-uglink-error'), 'invalid_origin');
  assert.equal(calls, 0);
});

test('a UGREEN login redirect refreshes the session and retries a GET once', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const loginRedirect = () => new Response(null, {
    status: 302,
    headers: { Location: 'http://test-device.example.ug.link/desktop/#/login/account' }
  });
  const mocked = installSuccessfulLoginFetch(
    publicKey,
    (call) => call === 1 ? loginRedirect() : new Response('proxied')
  );
  globalThis.fetch = mocked.fetch;
  const { env, values, keys } = cachedEnvironment();

  const response = await worker.fetch(new Request('https://service.example.com/v1/models'), env);

  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'proxied');
  assert.equal(mocked.proxyCalls(), 2);
  assert.equal(mocked.loginCalls(), 1);
  assert.equal(JSON.parse(values.get(keys.session) ?? '').cookie, 'ugreen-proxy-token=fresh-session');
});

test('an upstream network failure forces rediscovery and retries a GET once', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const mocked = installSuccessfulLoginFetch(publicKey, (call) => {
    if (call === 1) throw new Error('stale proxy origin');
    return new Response('proxied after rediscovery');
  });
  globalThis.fetch = mocked.fetch;
  const { env, values, keys } = cachedEnvironment();

  const response = await worker.fetch(new Request('https://service.example.com/v1/models'), env);

  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'proxied after rediscovery');
  assert.equal(mocked.proxyCalls(), 2);
  assert.equal(mocked.loginCalls(), 1);
  assert.equal(JSON.parse(values.get(keys.session) ?? '').loginOrigin, 'https://test-device.example.ug.link');
});

test('a request with a body is not replayed after a UGREEN login redirect', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { env, values, keys } = cachedEnvironment();
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(null, {
      status: 302,
      headers: { Location: 'http://test-device.example.ug.link/desktop/#/login/account' }
    });
  };

  const response = await worker.fetch(new Request('https://service.example.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'hello' })
  }), env);

  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-uglink-error'), 'proxy_session_expired');
  assert.equal(response.headers.get('retry-after'), '0');
  assert.equal(calls, 1);
  assert.equal(values.has(keys.session), false);
  assert.equal(values.has(discoveryCacheKey('stable-client-id')), false);
});

test('an ambiguous network failure never asks clients to replay a request body', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { env, values, keys } = cachedEnvironment();
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('connection closed after sending request');
  };

  const response = await worker.fetch(new Request('https://service.example.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'hello' })
  }), env);

  assert.equal(response.status, 502);
  assert.equal(response.headers.get('x-uglink-error'), 'proxy_session_unavailable');
  assert.equal(response.headers.has('retry-after'), false);
  assert.equal(calls, 1);
  assert.equal(values.has(keys.session), false);
});

test('a renewed session is never retried more than once', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const mocked = installSuccessfulLoginFetch(publicKey, () => new Response(null, {
    status: 302,
    headers: { Location: 'http://test-device.example.ug.link/desktop/#/login/account' }
  }));
  globalThis.fetch = mocked.fetch;
  const { env, values, keys } = cachedEnvironment();

  const response = await worker.fetch(new Request('https://service.example.com/v1/models'), env);

  assert.equal(response.status, 502);
  assert.equal(response.headers.get('x-uglink-error'), 'proxy_session_unavailable');
  assert.equal(mocked.proxyCalls(), 2);
  assert.equal(mocked.loginCalls(), 1);
  assert.equal(values.has(keys.session), false);
});

test('a failed send after refresh clears the renewed session', async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const mocked = installSuccessfulLoginFetch(publicKey, (call) => {
    if (call === 1) {
      return new Response(null, {
        status: 302,
        headers: { Location: 'http://test-device.example.ug.link/desktop/#/login/account' }
      });
    }
    throw new Error('renewed proxy origin failed');
  });
  globalThis.fetch = mocked.fetch;
  const { env, values, keys } = cachedEnvironment();

  const response = await worker.fetch(new Request('https://service.example.com/v1/models'), env);

  assert.equal(response.status, 502);
  assert.equal(mocked.proxyCalls(), 2);
  assert.equal(mocked.loginCalls(), 1);
  assert.equal(values.has(keys.session), false);
  assert.equal(values.has(discoveryCacheKey('stable-client-id')), false);
});
