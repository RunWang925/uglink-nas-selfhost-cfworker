import { proxyFailureCode } from '../../domain/proxy/errors';
import {
  parseServiceMap,
  requestHostname,
  resolveServiceRoute,
  type ServiceRoute
} from '../../domain/proxy/routing';
import type {
  GatewayLogger,
  ProxySessionService,
  ProxyTicketReuseService,
  ProxyTicketService,
  ProxyTransport
} from './ports';
import { SELFHOST_VERSION } from '../../selfhost-version';

const HEALTH_PATH = '/.well-known/uglink-worker-health';
const TICKET_PATH = '/__uglink/ticket';
const TICKET_SCRIPT_PATH = '/__uglink/ticket.js';
const VISITOR_COOKIE = 'uglink_v';
const REUSE_TTL_DISPLAY = '30 分钟';
const REPLAY_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const HTML_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; form-action 'self' https://*.ug.link https://*.ugdocker.link; base-uri 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Content-Type-Options': 'nosniff'
};
const TICKET_ERROR_MESSAGES: Record<string, string> = {
  invalid_credentials: 'NAS 登录凭据无效。',
  account_locked: 'NAS 账号已被锁定。',
  login_source_blocked: '当前登录来源被 NAS 限制。',
  account_blocked: 'NAS 账号暂时无法登录。',
  password_expired: 'NAS 登录密码已经过期。',
  otp_required: '当前账号启用了二次验证，暂不支持绿联跳转模式。',
  authentication_backoff: '登录冷却时间尚未结束，请稍后再试。',
  authentication_timeout: '登录 NAS 超时，请稍后再试。',
  authentication_unavailable: '暂时无法连接 NAS，请稍后再试。',
  authentication_failed: '登录 NAS 失败，请稍后再试。'
};
const TICKET_RETRY_MAX = 5;
const TICKET_RETRY_DELAY_SECONDS = 60;

export interface GatewayRuntime {
  serviceMap: string;
  setupMode: boolean;
}

/**
 * Real user navigations (address bar, clicked links) carry Fetch Metadata;
 * browser prefetch/speculative requests do not (mode is 'prefetch'/'cors').
 * Issuing a ticket on navigation is safe; issuing on prefetch would burn
 * UGREEN login attempts without any user action.
 */
function isTopLevelNavigation(request: Request): boolean {
  // Fetch Metadata headers are only attached on secure (HTTPS) origins, so a
  // plain-HTTP gateway (http://ip:port) never receives Sec-Fetch-Mode at all.
  // An absent header must therefore count as a navigation — treating it as
  // "not a navigation" made every real HTTP visit render the intermediate
  // auto-submit card for a second before the script submitted the form.
  // Explicit non-navigate modes (e.g. prefetch) still get the safe page.
  const mode = request.headers.get('Sec-Fetch-Mode');
  return mode === null || mode === 'navigate';
}

export interface GatewayDependencies {
  sessions: ProxySessionService;
  tickets: ProxyTicketService;
  ticketReuse: ProxyTicketReuseService;
  transport: ProxyTransport;
  logger: GatewayLogger;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function htmlResponse(request: Request, html: string, status = 200): Response {
  return new Response(request.method === 'HEAD' ? null : html, {
    status,
    headers: HTML_HEADERS
  });
}

function readVisitorId(request: Request): string | null {
  const cookie = request.headers.get('Cookie') ?? '';
  const match = cookie.match(/(?:^|;\s*)uglink_v=([a-zA-Z0-9-]{8,64})/u);
  return match?.[1] ?? null;
}

function visitorIdFor(request: Request): { id: string; isNew: boolean } {
  const existing = readVisitorId(request);
  return existing ? { id: existing, isNew: false } : { id: crypto.randomUUID(), isNew: true };
}

function visitorCookie(request: Request, visitorId: string): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${VISITOR_COOKIE}=${visitorId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`;
}

function ticketRedirect(location: string, request: Request, visitorId: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      'Cache-Control': 'no-store',
      Location: location,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Set-Cookie': visitorCookie(request, visitorId)
    }
  });
}

function ticketPage(
  request: Request,
  hostname: string,
  error?: string,
  status = 200,
  options: {
    force?: boolean;
    serviceName?: string;
    autoRetry?: { attempt: number; max: number; delaySeconds: number };
    failure?: boolean;
  } = {}
): Response {
  // When auto-retry is active the blue countdown box already explains the
  // situation; showing the red error copy too would just duplicate it.
  const message = error && !options.autoRetry
    ? `<p class="error" role="alert">${escapeHtml(error)}</p>`
    : '';
  const autoRetry = options.autoRetry;
  const action = autoRetry
    ? `${TICKET_PATH}?retry=${autoRetry.attempt}`
    : options.force ? `${TICKET_PATH}?force=1` : TICKET_PATH;
  // Service name is optional: when configured we show name + mode + domain,
  // otherwise just the domain. Both are escaped before landing in HTML.
  const serviceName = options.serviceName?.trim() ? escapeHtml(options.serviceName.trim()) : '';
  const identityBlock = serviceName
    ? `<div class="svc-card"><div class="svc-top"><span class="svc-ic">▤</span><span class="svc-name">${serviceName}</span><span class="svc-mode">绿联跳转</span></div><div class="svc-url">${escapeHtml(hostname)}</div></div>`
    : `<div class="svc-card"><div class="svc-top"><span class="svc-ic">▤</span><span class="svc-mode">绿联跳转</span></div><div class="svc-url">${escapeHtml(hostname)}</div></div>`;
  const retryHint = autoRetry
    ? `<div class="retry-status" id="retry-status" role="status"><div class="retry-head">正在为你准备登录链接 <span class="retry-sec"><span id="retry-countdown">${autoRetry.delaySeconds}</span> 秒</span></div><div class="retry-track"><i></i></div><p class="retry-sub">冷却结束后会自动重新打开，最多约 5 分钟，无需手动刷新。</p></div>`
    : '';
  // Backoff pages retry fully automatically, so a manual button and the
  // reuse/force hint are both misleading there — hide both (the buttonless
  // form is still rendered because the countdown script submits it).
  // Failure pages keep a single retry button but drop the reuse hint.
  // Only the normal entry page shows the full button + reuse hint.
  const failure = options.failure === true;
  const submitButton = autoRetry
    ? ''
    : `<button type="submit">${failure ? '重试打开' : '打开服务'}</button>`;
  const reuseHint = autoRetry || failure
    ? ''
    : `<p class="hint">同一设备 ${REUSE_TTL_DISPLAY} 内重复打开无需重新登录，每次都会为你签发新的登录链接；换设备或链接失效时点此<a href="/?force=1">强制重新签发</a>。</p>`;
  const title = autoRetry
    ? '正在为你准备登录链接'
    : failure ? '暂时无法打开服务' : '打开 NAS 服务';
  const lead = autoRetry
    ? '出于风控安全考虑，这个服务最近在其它设备上打开过，正处于短暂冷却期。页面会自动完成剩余步骤，你无需操作。'
    : failure
      ? '多次自动重试仍未成功，可能是绿联登录仍在冷却。'
      : `<strong>${escapeHtml(hostname)}</strong> 使用绿联跳转。点击后会签发一次性登录链接，并跳转到绿联中继域名。`;
  return htmlResponse(request, `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>打开 NAS 服务</title>
  <style>
    :root { color-scheme: light; font-family: ui-sans-serif, system-ui, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; color: #232a36; background: #eef2f8; }
    main { width: min(100%, 480px); padding: 32px; border: 1px solid #dde4ee; border-radius: 24px; background: #fff; box-shadow: 0 20px 60px rgba(24, 52, 88, 0.1); }
    .brand-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-bottom: 14px; margin-bottom: 18px; border-bottom: 1px solid #dde4ee; }
    .brand-mark { display: flex; align-items: center; gap: 9px; }
    .brand-logo { width: 34px; height: 34px; flex: none; border-radius: 9px; background: linear-gradient(135deg,#2a7ad6,#0b4f96); color: #fff; display: grid; place-items: center; font-weight: 800; font-size: 12px; }
    .brand-text b { display: block; font-size: 13px; color: #232a36; line-height: 1.3; }
    .brand-text small { display: block; font-size: 10px; color: #8b97a7; letter-spacing: .06em; }
    .secure-tag { font-size: 11px; font-weight: 700; color: #0f8a63; background: #e6f5ee; padding: 5px 9px; border-radius: 999px; white-space: nowrap; }
    h1 { margin: 0 0 10px; font-size: clamp(24px, 6vw, 30px); line-height: 1.2; }
    p { color: #5b7190; line-height: 1.7; margin: 0; }
    strong { color: #232a36; overflow-wrap: anywhere; }
    .svc-card { margin: 18px 0 4px; padding: 12px 14px; border: 1px solid #dde4ee; border-radius: 12px; background: #f7f9fc; }
    .svc-top { display: flex; align-items: center; gap: 8px; }
    .svc-ic { width: 20px; height: 20px; border-radius: 5px; background: #185fa5; color: #fff; display: grid; place-items: center; font-size: 11px; }
    .svc-name { font-size: 14px; font-weight: 700; color: #232a36; }
    .svc-mode { margin-left: auto; padding: 2px 8px; border-radius: 999px; background: #e8f1fb; color: #185fa5; font-size: 11px; font-weight: 700; }
    .svc-url { margin-top: 6px; font-family: ui-monospace, monospace; font-size: 12px; color: #5b7190; overflow-wrap: anywhere; }
    form { margin: 24px 0 16px; }
    button { width: 100%; min-height: 50px; border: 0; border-radius: 14px; color: #fff; background: #2563eb; font: inherit; font-weight: 700; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    .hint { font-size: 12px; }
    .error { padding: 12px 14px; border-radius: 12px; color: #9f2d20; background: #fff1ee; font-size: 14px; }
    .retry-status { margin-top: 18px; padding: 14px; border-radius: 12px; color: #1d4ed8; background: #eff5ff; }
    .retry-head { display: flex; align-items: baseline; justify-content: space-between; font-size: 14px; font-weight: 600; }
    .retry-sec { font-size: 22px; font-weight: 800; font-variant-numeric: tabular-nums; }
    .retry-track { height: 8px; border-radius: 999px; background: #d8e6fb; overflow: hidden; margin: 10px 0; }
    .retry-track i { display: block; height: 100%; width: 0%; border-radius: 999px; background: linear-gradient(90deg,#3b82f6,#185fa5); animation: retryfill ${autoRetry ? autoRetry.delaySeconds : 60}s linear forwards; }
    @keyframes retryfill { to { width: 100%; } }
    .retry-sub { color: #5b7190; font-size: 12px; }
  </style>
</head>
<body>
  <main>
    <div class="brand-head">
      <div class="brand-mark">
        <span class="brand-logo">UG</span>
        <div class="brand-text"><b>你的绿联 NAS · 安全跳转</b><small>UGREEN NAS · SECURE ACCESS</small></div>
      </div>
      <span class="secure-tag">● 已加密</span>
    </div>
    <h1>${title}</h1>
    <p>${lead}</p>
    ${identityBlock}
    ${message}
    ${retryHint}
    <form method="post" action="${action}" id="ticket-form"${autoRetry ? ` data-auto-retry-delay="${autoRetry.delaySeconds}" data-auto-retry-attempt="${autoRetry.attempt}" data-auto-retry-max="${autoRetry.max}"` : ''}>
      ${submitButton}
    </form>
    ${reuseHint}
  </main>
  <script src="${TICKET_SCRIPT_PATH}" defer></script>
</body>
</html>`, status);
}

function ticketFailureResponse(
  request: Request,
  hostname: string,
  error: unknown,
  serviceName?: string
): Response {
  const code = proxyFailureCode(error) ?? 'ticket_unavailable';
  const message = TICKET_ERROR_MESSAGES[code] ?? '暂时无法签发登录链接，请稍后再试。';
  const response = ticketPage(request, hostname, message, 502, { serviceName, failure: true });
  response.headers.set('X-UGLINK-Error', code);
  return response;
}

function ticketBackoffResponse(
  request: Request,
  hostname: string,
  attempt: number,
  serviceName?: string
): Response {
  const response = ticketPage(
    request,
    hostname,
    TICKET_ERROR_MESSAGES.authentication_backoff,
    503,
    {
      serviceName,
      autoRetry: {
        attempt,
        max: TICKET_RETRY_MAX,
        delaySeconds: TICKET_RETRY_DELAY_SECONDS
      }
    }
  );
  response.headers.set('X-UGLINK-Error', 'authentication_backoff');
  return response;
}

function isCrossOrigin(request: Request): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return true;

  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return true;

  try {
    return new URL(origin).origin !== new URL(request.url).origin;
  } catch {
    return true;
  }
}

async function issueTicketResponse(
  request: Request,
  hostname: string,
  route: ServiceRoute,
  dependencies: GatewayDependencies,
  force: boolean,
  retryAttempt = 0
): Promise<Response> {
  const { id: visitorId } = visitorIdFor(request);
  try {
    if (!force) {
      const cachedState = await dependencies.ticketReuse.get(visitorId, route.port);
      if (cachedState) {
        try {
          // Cached login state -> mint a brand-new one-time ticket. Never
          // redirect to a stored URL: its token was already consumed.
          const ticket = await dependencies.tickets.issueFromState(route.port, cachedState);
          dependencies.logger.info({ event: 'ticket_reused', hostname, port: route.port });
          return ticketRedirect(ticket.url, request, visitorId);
        } catch (reuseError) {
          // Stale/expired login state: drop it and re-login from scratch.
          dependencies.logger.info({
            event: 'ticket_reuse_invalid',
            hostname,
            port: route.port,
            error: reuseError instanceof Error ? reuseError.message : String(reuseError)
          });
          await dependencies.ticketReuse.clear(visitorId, route.port);
        }
      }
    }
    const ticket = await dependencies.tickets.issue(route.port);
    if (ticket.reuseState) {
      await dependencies.ticketReuse.put(visitorId, route.port, ticket.reuseState);
    }
    return ticketRedirect(ticket.url, request, visitorId);
  } catch (error) {
    dependencies.logger.error({
      event: 'ticket_issue_failed',
      hostname,
      port: route.port,
      attempt: retryAttempt,
      error: error instanceof Error ? error.message : String(error)
    });
    // Backoff pages auto-retry so the visitor does not need to refresh manually.
    if (proxyFailureCode(error) === 'authentication_backoff' && retryAttempt < TICKET_RETRY_MAX) {
      const response = ticketBackoffResponse(request, hostname, retryAttempt + 1, route.name);
      response.headers.set('Set-Cookie', visitorCookie(request, visitorId));
      return response;
    }
    const response = ticketFailureResponse(request, hostname, error, route.name);
    response.headers.set('Set-Cookie', visitorCookie(request, visitorId));
    return response;
  }
}

async function ticketIssuanceResponse(
  request: Request,
  hostname: string,
  route: ServiceRoute,
  dependencies: GatewayDependencies
): Promise<Response> {
  if (request.method !== 'POST') {
    const response = ticketPage(request, hostname, '请从入口页点击“打开服务”重新签发。', 405, { serviceName: route.name });
    response.headers.set('Allow', 'POST');
    return response;
  }
  if (isCrossOrigin(request)) {
    const response = ticketPage(request, hostname, '请求来源校验失败，请从服务入口页重新打开后再试。', 403, { serviceName: route.name });
    response.headers.set('X-UGLINK-Error', 'invalid_origin');
    return response;
  }

  const url = new URL(request.url);
  const force = url.searchParams.has('force');
  const retryAttemptRaw = Number(url.searchParams.get('retry') ?? '0');
  const retryAttempt = Number.isFinite(retryAttemptRaw) && retryAttemptRaw > 0
    ? Math.floor(retryAttemptRaw)
    : 0;
  return issueTicketResponse(request, hostname, route, dependencies, force, retryAttempt);
}

function canReplayAutomatically(request: Request): boolean {
  return REPLAY_SAFE_METHODS.has(request.method) && request.body === null;
}

function jsonResponse(request: Request, value: unknown, status = 200): Response {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8'
  });
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(value), { status, headers });
}

function setupResponse(request: Request): Response {
  return jsonResponse(request, {
    status: 'setup_required',
    message: 'Configure config/uglink.config.json and deploy again.'
  });
}

function proxySessionResponse(request: Request, retryable: boolean): Response {
  const status = retryable ? 503 : 502;
  const code = retryable ? 'proxy_session_expired' : 'proxy_session_unavailable';
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-UGLINK-Error': code
  });
  if (retryable) headers.set('Retry-After', '0');
  const body = request.method === 'HEAD' ? null : JSON.stringify({
    error: code,
    message: retryable
      ? 'UGREEN proxy session expired. Retry the request.'
      : 'UGREEN proxy session could not be established.'
  });
  return new Response(body, { status, headers });
}

export async function handleGatewayRequest(
  request: Request,
  runtime: GatewayRuntime,
  dependencies: GatewayDependencies
): Promise<Response> {
  let services: Map<string, ServiceRoute>;
  try {
    services = parseServiceMap(runtime.serviceMap);
  } catch (error) {
    dependencies.logger.error({
      event: 'invalid_service_map',
      error: error instanceof Error ? error.message : String(error)
    });
    return new Response('Worker service configuration is invalid', { status: 500 });
  }

  const hostname = requestHostname(request);
  const route = resolveServiceRoute(services, hostname);
  const setupMode = runtime.setupMode || services.size === 0;
  const pathname = new URL(request.url).pathname;

  if (pathname === HEALTH_PATH) {
    return jsonResponse(request, {
      status: 'ok',
      mode: setupMode ? 'setup' : 'active',
      hostnameConfigured: Boolean(route),
      serviceCount: services.size,
      version: SELFHOST_VERSION
    });
  }
  if (setupMode) return setupResponse(request);
  if (!route) return new Response('Service not configured for this hostname', { status: 404 });

  if (route.accessMode === 'ticket') {
    if (pathname === TICKET_SCRIPT_PATH) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
      }
      return new Response(request.method === 'HEAD' ? null : [
        '// Auto-submit the ticket form so visitors land directly on the relay.',
        '// Backoff pages (marked with data-auto-retry-delay) are handled FIRST:',
        '// they show a live countdown and resubmit when it reaches zero. Only',
        '// then do we look for .error, so a buttonless backoff page with no',
        '// .error element can never be mistaken for a normal page and submit early.',
        'var form = document.getElementById("ticket-form");',
        'if (form && form.dataset.autoRetryDelay) {',
        '  var delay = parseInt(form.dataset.autoRetryDelay, 10) || 60;',
        '  var attempt = parseInt(form.dataset.autoRetryAttempt, 10) || 1;',
        '  var max = parseInt(form.dataset.autoRetryMax, 10) || 5;',
        '  var status = document.getElementById("retry-status");',
        '  var counter = document.getElementById("retry-countdown");',
        '  if (attempt > max) {',
        '    if (status) status.textContent = "多次自动重试仍未成功，请稍后重新打开服务再试。";',
        '  } else {',
        '    var left = delay;',
        '    var timer = setInterval(function () {',
        '      left -= 1;',
        '      if (counter) counter.textContent = String(Math.max(left, 0));',
        '      if (left <= 0) { clearInterval(timer); form.submit(); }',
        '    }, 1000);',
        '  }',
        '} else if (form && !document.querySelector(".error")) {',
        '  form.submit();',
        '}'
      ].join('\n'), {
        status: 200,
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }
    if (pathname === TICKET_PATH) {
      return ticketIssuanceResponse(request, hostname, route, dependencies);
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      const force = new URL(request.url).searchParams.has('force');
      // Real navigations issue the ticket immediately and 303 to the relay —
      // no intermediate page. Anything else (prefetch, legacy browsers, HEAD)
      // gets the auto-submit page as before.
      if (request.method === 'GET' && (isTopLevelNavigation(request) || force)) {
        return issueTicketResponse(request, hostname, route, dependencies, force);
      }
      return ticketPage(request, hostname, undefined, 200, { force, serviceName: route.name });
    }
    return new Response('Method not allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }
    });
  }

  const port = route.port;
  try {
    let session = await dependencies.sessions.get(port);
    let response: Response;
    try {
      response = await dependencies.transport.send(request, session);
    } catch {
      await dependencies.sessions.invalidate(port);
      dependencies.logger.info({ event: 'proxy_upstream_unavailable', hostname, port, method: request.method });
      if (!canReplayAutomatically(request)) return proxySessionResponse(request, false);
      session = await dependencies.sessions.refresh(port);
      try {
        response = await dependencies.transport.send(request, session);
      } catch (error) {
        await dependencies.sessions.invalidate(port);
        throw error;
      }
    }

    if (dependencies.transport.isSessionExpired(response, session)) {
      await response.body?.cancel();
      dependencies.logger.info({ event: 'proxy_session_expired', hostname, port, method: request.method });

      if (!canReplayAutomatically(request)) {
        await dependencies.sessions.invalidate(port);
        return proxySessionResponse(request, true);
      }

      session = await dependencies.sessions.refresh(port);
      try {
        response = await dependencies.transport.send(request, session);
      } catch (error) {
        await dependencies.sessions.invalidate(port);
        throw error;
      }
      if (dependencies.transport.isSessionExpired(response, session)) {
        await response.body?.cancel();
        await dependencies.sessions.invalidate(port);
        return proxySessionResponse(request, false);
      }
    }
    return response;
  } catch (error) {
    const failureCode = proxyFailureCode(error);
    dependencies.logger.error({
      event: 'proxy_request_failed',
      hostname,
      port,
      error: error instanceof Error ? error.message : String(error)
    });
    return new Response('Upstream proxy request failed', {
      status: 502,
      headers: failureCode ? { 'X-UGLINK-Error': failureCode } : undefined
    });
  }
}
