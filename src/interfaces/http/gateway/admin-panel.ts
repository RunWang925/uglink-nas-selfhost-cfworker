import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http';
import { readFile, stat, writeFile } from 'node:fs/promises';
import type { TrafficSnapshot } from '../../../infrastructure/monitoring/traffic-stats';
import type { NodeGatewayStoredConfig } from './node-config';
import { SELFHOST_VERSION } from '../../../selfhost-version';
import { compareVersions } from '../../../lib/semver';

const MAX_BODY_BYTES = 262_144;

// The container cannot rebuild itself: it only owns the mounted /data volume.
// Updates run on the host via server-update.sh, triggered by writing a request
// file into /data which a systemd path unit watches on the host.
const REPO_VERSION_URLS = [
  'https://raw.githubusercontent.com/RunWang925/uglink-nas-selfhost-cfworker/main/VERSION',
  'https://cdn.jsdelivr.net/gh/RunWang925/uglink-nas-selfhost-cfworker@main/VERSION'
];

interface UpdateStatusRecord {
  status: string;
  from: string;
  to: string;
  at: string;
  message: string;
}

async function fetchLatestVersion(): Promise<{ latest: string | null; source: string | null }> {
  for (const url of REPO_VERSION_URLS) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) continue;
      const text = (await response.text()).trim();
      if (/^v\d+\.\d+\.\d+$/u.test(text)) return { latest: text, source: url };
    } catch {
      // Try the next mirror.
    }
  }
  return { latest: null, source: null };
}

async function readUpdateStatus(statusPath: string): Promise<UpdateStatusRecord | null> {
  try {
    const raw = await readFile(statusPath, 'utf8');
    const parsed = JSON.parse(raw) as UpdateStatusRecord;
    if (parsed && typeof parsed.status === 'string') return parsed;
    return null;
  } catch {
    return null;
  }
}

export interface AdminStatusService {
  name: string;
  nasPort: number;
  serverPort: number;
  accessMode: string;
  listening: boolean;
}

export interface AdminPanelOptions {
  port: number;
  token: string;
  /** When null the panel is a read-only status screen: PUT /api/config is rejected. */
  unlockToken: string | null;
  getStored: () => NodeGatewayStoredConfig | null;
  applyConfig: (config: NodeGatewayStoredConfig) => { ok: true };
  getTraffic: () => TrafficSnapshot;
  /** Live listener status so the panel can show which ports are serving. */
  getServices?: () => AdminStatusService[];
  /** Mounted data dir inside the container: update request/status files. */
  updateRequestPath?: string;
  updateStatusPath?: string;
  logger: {
    info(event: Record<string, unknown>): void;
    error(event: Record<string, unknown>): void;
  };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('payload too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.end(body);
}

function authorized(request: IncomingMessage, url: URL, token: string): boolean {
  const header = request.headers['x-admin-token'];
  if (typeof header === 'string' && header === token) return true;
  return url.searchParams.get('token') === token;
}

// Brute-force protection: after too many failed token attempts from one IP
// within a window, reject that IP outright (even with the correct token) so
// token guessing cannot be automated. Window resets after it expires.
const AUTH_WINDOW_MS = 60_000;
const AUTH_MAX_FAILURES = 20;
const authFailures = new Map<string, { count: number; resetAt: number }>();

function clientIp(request: IncomingMessage): string {
  return request.socket.remoteAddress ?? 'unknown';
}

function authThrottled(ip: string): boolean {
  const entry = authFailures.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    authFailures.delete(ip);
    return false;
  }
  return entry.count >= AUTH_MAX_FAILURES;
}

function recordAuthFailure(ip: string): void {
  const now = Date.now();
  const entry = authFailures.get(ip);
  if (!entry || now > entry.resetAt) {
    authFailures.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS });
    return;
  }
  entry.count += 1;
  // Keep the map bounded even under address spoofing.
  if (authFailures.size > 10_000) {
    for (const [key, value] of authFailures) {
      if (now > value.resetAt) authFailures.delete(key);
    }
  }
}

function clearAuthFailures(ip: string): void {
  authFailures.delete(ip);
}

function publicConfig(config: NodeGatewayStoredConfig | null, traffic: TrafficSnapshot): Record<string, unknown> {
  if (!config) {
    return { configured: false, services: [], traffic };
  }
  return {
    configured: true,
    uglinkId: config.uglinkId,
    username: config.username,
    hasPassword: config.password.length > 0,
    sessionNamespace: config.sessionNamespace,
    trafficMonthlyThresholdGb: config.trafficMonthlyThresholdGb,
    services: config.services,
    traffic
  };
}

const PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>UGLINK 自托管网关</title>
<style>
  :root { color-scheme: light; font-family: ui-sans-serif, system-ui, sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: #f4f8fd; color: #10233f; }
  main { max-width: 960px; margin: 0 auto; display: grid; gap: 20px; }
  h1 { margin: 0; font-size: 24px; }
  h2 { margin: 0 0 12px; font-size: 16px; }
  section { padding: 20px; border: 1px solid #dbe5f0; border-radius: 14px; background: #fff; }
  label { display: block; margin: 10px 0 4px; font-size: 13px; color: #5b7190; }
  input, select { width: 100%; max-width: 320px; padding: 8px 10px; border: 1px solid #c6d4e5; border-radius: 8px; font: inherit; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { padding: 8px; border-bottom: 1px solid #e6edf5; text-align: left; }
  th { color: #5b7190; font-weight: 500; font-size: 13px; }
  td input, td select { max-width: 140px; padding: 6px 8px; }
  button { padding: 8px 14px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font: inherit; font-weight: 500; cursor: pointer; }
  button.ghost { background: #eef3fa; color: #24507c; }
  button.danger { background: #fdecec; color: #a32d2d; }
  .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  .muted { color: #5b7190; font-size: 13px; }
  .warn { padding: 12px 14px; border-radius: 10px; background: #fff6e0; color: #854f0b; font-size: 14px; margin-bottom: 12px; }
  .stat { font-size: 20px; font-weight: 500; }
  .stat-text { font-size: 15px; font-weight: 500; min-width: 120px; }
  .ok { color: #0f6e56; } .bad { color: #a32d2d; }
  #message { margin-top: 10px; font-size: 13px; min-height: 18px; }
  .error { color: #a32d2d; } .success { color: #0f6e56; }
</style>
</head>
<body>
<main>
  <h1>UGLINK 自托管网关（SELFHOST 版） <span class="muted" style="font-size:13px">— 状态屏 · ${SELFHOST_VERSION}</span></h1>
  <div id="warn"></div>

  <section>
    <h2>运行概览 <span class="muted">— 配置由 NAS 控制台同步，此处为只读</span></h2>
    <div class="row">
      <div><div class="muted">UGREENlink ID</div><div class="stat-text" id="roUglinkId">-</div></div>
      <div><div class="muted">NAS 用户名</div><div class="stat-text" id="roUsername">-</div></div>
      <div><div class="muted">月流量阈值</div><div class="stat-text" id="roThreshold">-</div></div>
      <div><div class="muted">远程编辑</div><div class="stat-text" id="roEditState">-</div></div>
    </div>
  </section>

  <section>
    <h2>端口映射（当前生效）</h2>
    <table id="servicesRO">
      <thead><tr><th>名称</th><th>NAS 端口 → 服务器端口</th><th>访问方式</th><th>状态</th></tr></thead>
      <tbody id="roRows"></tbody>
    </table>
    <p class="muted" id="accessHintRO"></p>
    <div class="row" style="margin-top:12px">
      <button class="ghost" id="unlock">临时解锁编辑</button>
      <span class="muted">紧急情况下可在此临时修改配置；日常请在 NAS 控制台操作。</span>
    </div>
    <div id="message"></div>
  </section>

  <section id="editSection" style="display:none">
    <h2>编辑配置 <span class="muted">— 已临时解锁</span></h2>
    <label>UGREENlink ID</label><input id="uglinkId" placeholder="绿联远程访问 ID">
    <label>NAS 用户名</label><input id="username" autocomplete="off">
    <label>NAS 密码 <span class="muted">(留空表示不修改)</span></label><input id="password" type="password" autocomplete="new-password">
    <label>会话命名空间</label><input id="sessionNamespace" placeholder="default">
    <label>月流量预警阈值 (GB，留空不预警)</label><input id="threshold" placeholder="例如 100">
    <h2 style="margin-top:16px">端口映射 <span class="muted">— 服务器端口 → NAS 端口</span></h2>
    <table id="services">
      <thead><tr><th>名称</th><th>NAS 端口</th><th>服务器端口</th><th>访问方式</th><th>状态</th><th></th></tr></thead>
      <tbody></tbody>
    </table>
    <div class="row" style="margin-top:12px">
      <button class="ghost" id="add">添加映射</button>
      <button id="save">保存并生效</button>
      <button class="danger" id="lock">重新锁定</button>
      <span class="muted" id="accessHint"></span>
    </div>
  </section>

  <section>
    <h2>版本与更新</h2>
    <div class="row">
      <div><div class="muted">当前版本</div><div class="stat-text" id="updCurrent">-</div></div>
      <div><div class="muted">仓库最新</div><div class="stat-text" id="updLatest">-</div></div>
      <div><div class="muted">上次更新</div><div class="stat-text" id="updLast">-</div></div>
    </div>
    <div class="row" style="margin-top:12px">
      <button class="ghost" id="updCheck">检查更新</button>
      <button id="updRun">立即更新</button>
      <span class="muted">更新期间跳转请求会中断几秒；更新日志见服务器 /opt/uglink/update.log。</span>
    </div>
    <div id="updMsg"></div>
  </section>

  <section>
    <h2>流量统计</h2>
    <div class="row">
      <div><div class="muted">本月已用</div><div class="stat" id="monthTotal">-</div></div>
      <div><div class="muted">历史累计</div><div class="stat" id="allTotal">-</div></div>
      <div><div class="muted">统计周期</div><div class="stat" id="period">-</div></div>
    </div>
    <table style="margin-top:12px"><thead><tr><th>服务</th><th>本月接收</th><th>本月发出</th><th>合计</th></tr></thead><tbody id="trafficRows"></tbody></table>
    <p class="muted">字节数为近似值：请求/响应头按固定值估算，正文按实际流过字节计。</p>
  </section>
</main>
<script>
  var TOKEN = localStorage.getItem('uglink_admin_token') || '';
  var UNLOCK = sessionStorage.getItem('uglink_unlock_token') || '';
  var current = { services: [] };

  function fmt(bytes) {
    if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return bytes + ' B';
  }
  function esc(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function setToken(token) { TOKEN = token; localStorage.setItem('uglink_admin_token', token); }
  function setUnlock(token) { UNLOCK = token; sessionStorage.setItem('uglink_unlock_token', token); }
  function msg(text, kind) {
    var el = document.getElementById('message');
    el.textContent = text;
    el.className = kind || '';
  }

  function api(path, options, retried) {
    options = options || {};
    options.headers = Object.assign({ 'X-Admin-Token': TOKEN }, options.headers || {});
    if (options.body) options.headers['Content-Type'] = 'application/json';
    if (options.method === 'PUT' && UNLOCK) options.headers['X-Admin-Unlock'] = UNLOCK;
    return fetch(path, options).then(function (response) {
      if (response.status === 401 && !retried) {
        var token = prompt('请输入管理面板访问令牌（首次运行可用 docker logs 查看）');
        if (token === null) throw new Error('未提供访问令牌');
        setToken(token);
        return api(path, options, true);
      }
      return response.json().then(function (data) {
        if (!response.ok) throw new Error(data.error || data.errors && data.errors.join(' ') || ('HTTP ' + response.status));
        return data;
      });
    });
  }

  function modeLabel(mode) { return mode === 'ticket' ? '绿联跳转' : '代理模式'; }

  function renderReadOnly(data) {
    document.getElementById('roUglinkId').textContent = data.uglinkId || '-';
    document.getElementById('roUsername').textContent = data.username || '-';
    document.getElementById('roThreshold').textContent = data.trafficMonthlyThresholdGb == null ? '未设置' : data.trafficMonthlyThresholdGb + ' GB';
    document.getElementById('roEditState').textContent = document.getElementById('editSection').style.display !== 'none'
      ? '已临时解锁' : '只读';
    document.getElementById('roEditState').className = 'stat-text ' + (document.getElementById('editSection').style.display !== 'none' ? '' : 'ok');
    var tbody = document.getElementById('roRows');
    tbody.innerHTML = (data.services || []).map(function (entry) {
      return '<tr><td>' + esc(entry.name || '') + '</td>'
        + '<td>' + esc(entry.nasPort || '') + ' → ' + esc(entry.serverPort || '') + '</td>'
        + '<td>' + modeLabel(entry.accessMode) + '</td>'
        + '<td class="pending" data-name="' + esc(entry.name || '') + '">…</td></tr>';
    }).join('') || '<tr><td colspan="4" class="muted">暂无映射</td></tr>';
    var ports = (data.services || []).map(function (s) { return s.serverPort; }).filter(Boolean);
    document.getElementById('accessHintRO').textContent = ports.length
      ? '可通过 http://服务器IP:' + ports.join(' 或 http://服务器IP:') + ' 访问'
      : '';
  }

  function applyListening(status) {
    var byName = {};
    (status.services || []).forEach(function (item) { byName[item.name] = item; });
    document.querySelectorAll('#servicesRO td.pending').forEach(function (cell) {
      var match = byName[cell.getAttribute('data-name')];
      cell.className = match && match.listening ? 'ok' : 'bad';
      cell.textContent = match && match.listening ? '● 监听中' : '● 未监听';
    });
    document.querySelectorAll('#services tbody tr').forEach(function (tr) {
      var name = tr.querySelector('.f-name').value.trim();
      var cell = tr.cells[4];
      var match = byName[name];
      cell.className = match && match.listening ? 'ok' : 'bad';
      cell.textContent = match && match.listening ? '● 监听中' : '● 未监听';
    });
  }

  function serviceRow(entry, status) {
    var tr = document.createElement('tr');
    tr.innerHTML = '<td><input class="f-name" value="' + esc(entry.name || '') + '" placeholder="名称"></td>'
      + '<td><input class="f-nas" value="' + esc(entry.nasPort || '') + '" placeholder="9"></td>'
      + '<td><input class="f-server" value="' + esc(entry.serverPort || '') + '" placeholder="9001"></td>'
      + '<td><select class="f-mode"><option value="proxy"' + (entry.accessMode !== 'ticket' ? ' selected' : '') + '>代理模式</option>'
      + '<option value="ticket"' + (entry.accessMode === 'ticket' ? ' selected' : '') + '>绿联跳转</option></select></td>'
      + '<td class="' + (status && status.listening ? 'ok">● 监听中' : 'bad">● 未监听') + '</td>'
      + '<td><button class="danger" type="button">删除</button></td>';
    tr.querySelector('button').addEventListener('click', function () { tr.remove(); updateHint(); });
    tr.querySelectorAll('input').forEach(function (input) { input.addEventListener('change', updateHint); });
    return tr;
  }

  function readRows() {
    return Array.from(document.querySelectorAll('#services tbody tr')).map(function (tr) {
      return {
        name: tr.querySelector('.f-name').value.trim(),
        nasPort: tr.querySelector('.f-nas').value.trim(),
        serverPort: tr.querySelector('.f-server').value.trim(),
        accessMode: tr.querySelector('.f-mode').value
      };
    });
  }
  function updateHint() {
    var ports = readRows().map(function (row) { return row.serverPort; }).filter(Boolean);
    document.getElementById('accessHint').textContent = ports.length
      ? '保存后即可通过 http://服务器IP:' + ports.join(' 或 http://服务器IP:') + ' 访问'
      : '';
  }

  function renderTraffic(traffic) {
    var monthly = traffic.monthlyTotals.rx + traffic.monthlyTotals.tx;
    document.getElementById('monthTotal').textContent = fmt(monthly);
    document.getElementById('allTotal').textContent = fmt(traffic.allTime.rx + traffic.allTime.tx);
    document.getElementById('period').textContent = traffic.period;
    var rows = document.getElementById('trafficRows');
    rows.innerHTML = traffic.monthlyServices.map(function (item) {
      var total = item.rx + item.tx;
      return '<tr><td>' + esc(item.service) + '</td><td>' + fmt(item.rx) + '</td><td>' + fmt(item.tx) + '</td><td>' + fmt(total) + '</td></tr>';
    }).join('') || '<tr><td colspan="4" class="muted">暂无流量记录</td></tr>';
    var banner = document.getElementById('warn');
    if (traffic.thresholdExceeded) {
      banner.innerHTML = '<div class="warn">本月流量已超过预警阈值（' + fmt(traffic.thresholdBytes) + '），请检查是否有异常访问。</div>';
    } else {
      banner.innerHTML = '';
    }
  }

  function fillEditForm(data) {
    document.getElementById('uglinkId').value = data.uglinkId || '';
    document.getElementById('username').value = data.username || '';
    document.getElementById('sessionNamespace').value = data.sessionNamespace || 'default';
    document.getElementById('threshold').value = data.trafficMonthlyThresholdGb == null ? '' : data.trafficMonthlyThresholdGb;
    var tbody = document.querySelector('#services tbody');
    tbody.innerHTML = '';
    (data.services || []).forEach(function (entry) { tbody.appendChild(serviceRow(entry, null)); });
    updateHint();
  }

  function enterEditMode() {
    var token = prompt('请输入编辑解锁令牌（服务器 .env 中的 UNLOCK_TOKEN；未设置则此网关禁止远程编辑）');
    if (token === null) return;
    setUnlock(token);
    fillEditForm(current);
    document.getElementById('editSection').style.display = '';
    document.getElementById('unlock').style.display = 'none';
    renderReadOnly(current);
    msg('已解锁：修改后点击“保存并生效”。', 'success');
  }

  function exitEditMode() {
    setUnlock('');
    document.getElementById('editSection').style.display = 'none';
    document.getElementById('unlock').style.display = '';
    document.getElementById('password').value = '';
    renderReadOnly(current);
    msg('已重新锁定。');
  }

  function load() {
    return api('/api/config').then(function (data) {
      current = data;
      renderReadOnly(data);
      if (UNLOCK) {
        fillEditForm(data);
        document.getElementById('editSection').style.display = '';
        document.getElementById('unlock').style.display = 'none';
        renderReadOnly(data);
      }
      if (!data.configured) {
        msg('尚未配置：请在 NAS 控制台推送配置，或临时解锁编辑。');
      }
      renderTraffic(data.traffic);
      return api('/api/status').then(applyListening);
    }).catch(function (error) { msg('加载失败：' + error.message, 'error'); });
  }

  document.getElementById('unlock').addEventListener('click', enterEditMode);
  document.getElementById('lock').addEventListener('click', exitEditMode);
  document.getElementById('add').addEventListener('click', function () {
    document.querySelector('#services tbody').appendChild(serviceRow({}, null));
    updateHint();
  });
  document.getElementById('save').addEventListener('click', function () {
    var payload = {
      uglinkId: document.getElementById('uglinkId').value.trim(),
      username: document.getElementById('username').value.trim(),
      password: document.getElementById('password').value,
      sessionNamespace: document.getElementById('sessionNamespace').value.trim() || 'default',
      trafficMonthlyThresholdGb: document.getElementById('threshold').value.trim(),
      services: readRows()
    };
    api('/api/config', { method: 'PUT', body: JSON.stringify(payload) }).then(function (data) {
      current = data;
      document.getElementById('password').value = '';
      msg('已保存并生效。', 'success');
      renderReadOnly(data);
      renderTraffic(data.traffic);
      return api('/api/status').then(applyListening);
    }).catch(function (error) {
      if (error.message.indexOf('解锁') !== -1 || error.message.indexOf('只读') !== -1) {
        setUnlock('');
        document.getElementById('editSection').style.display = 'none';
        document.getElementById('unlock').style.display = '';
        renderReadOnly(current);
      }
      msg('保存失败：' + error.message, 'error');
    });
  });

  load();
  setInterval(function () {
    api('/api/status').then(function (data) { applyListening(data); renderTraffic(data.traffic); }).catch(function () {});
  }, 10000);

  // ===== 版本与更新 =====
  var updRunning = false;
  function updMsg(text, kind) {
    var el = document.getElementById('updMsg');
    el.textContent = text;
    el.className = kind || '';
  }
  function renderLastUpdate(record) {
    var el = document.getElementById('updLast');
    if (!record) { el.textContent = '-'; return; }
    el.textContent = record.at + ' · ' + (record.status === 'ok' ? '成功' : record.status === 'failed' ? '失败' : record.status);
    el.className = 'stat-text ' + (record.status === 'ok' ? 'ok' : record.status === 'failed' ? 'bad' : '');
  }
  function refreshUpdateStatus() {
    api('/api/update/status').then(function (data) {
      document.getElementById('updCurrent').textContent = data.version || '-';
      renderLastUpdate(data.lastUpdate);
      if (data.pending && !updRunning) {
        updRunning = true;
        updMsg('更新请求已受理，正在由服务器执行（约 2–5 分钟），完成后自动刷新。', 'success');
        pollUpdateDone();
      }
    }).catch(function () {});
  }
  function pollUpdateDone() {
    var attempts = 0;
    var timer = setInterval(function () {
      attempts += 1;
      if (attempts > 72) { // ~6 minutes
        clearInterval(timer);
        updRunning = false;
        updMsg('更新超时：请到服务器查看 /opt/uglink/update.log，或 SSH 执行 bash /opt/uglink/server-update.sh manual。', 'error');
        return;
      }
      api('/api/update/status').then(function (data) {
        document.getElementById('updCurrent').textContent = data.version || '-';
        renderLastUpdate(data.lastUpdate);
        if (!data.pending) {
          clearInterval(timer);
          updRunning = false;
          var rec = data.lastUpdate;
          if (rec && rec.status === 'failed') {
            updMsg('更新失败：' + (rec.message || '详见 /opt/uglink/update.log') + '。可到服务器执行 bash /opt/uglink/server-update.sh manual 或按升级说明回滚。', 'error');
          } else if (rec && rec.status === 'ok') {
            updMsg('更新完成：' + rec.from + ' → ' + rec.to + '。', 'success');
          }
        }
      }).catch(function () {
        // Container restarts during update; keep polling through the outage.
      });
    }, 5000);
  }
  document.getElementById('updCheck').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true;
    updMsg('正在检查仓库最新版本…', '');
    api('/api/update/check').then(function (data) {
      btn.disabled = false;
      if (data.latest == null) {
        document.getElementById('updLatest').textContent = '获取失败';
        updMsg('无法访问 GitHub/jsDelivr，请稍后重试。', 'error');
        return;
      }
      document.getElementById('updLatest').textContent = data.latest;
      updMsg(data.upToDate ? '已是最新版本。' : ('发现新版本 ' + data.latest + '，可点击「立即更新」。'), data.upToDate ? 'success' : '');
    }).catch(function (error) {
      btn.disabled = false;
      updMsg('检查失败：' + error.message, 'error');
    });
  });
  document.getElementById('updRun').addEventListener('click', function () {
    if (updRunning) return;
    if (!window.confirm('确认立即更新网关？更新期间跳转请求会中断几秒，全程约 2–5 分钟。')) return;
    updRunning = true;
    updMsg('更新请求已发出，等待服务器执行…', 'success');
    api('/api/update', { method: 'POST', body: '{}' }).then(function () {
      pollUpdateDone();
    }).catch(function (error) {
      updRunning = false;
      updMsg('触发更新失败：' + error.message + '。可 SSH 执行 bash /opt/uglink/server-update.sh manual。', 'error');
    });
  });
  refreshUpdateStatus();
</script>
</body>
</html>
`;

export function createAdminServer(options: AdminPanelOptions): Server {
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (incoming, outgoing) => {
    void (async () => {
      const url = new URL(incoming.url ?? '/', 'http://localhost');
      try {
        if (incoming.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
          outgoing.statusCode = 200;
          outgoing.setHeader('Content-Type', 'text/html; charset=utf-8');
          outgoing.setHeader('Cache-Control', 'no-store');
          outgoing.end(PANEL_HTML);
          return;
        }

        if (!incoming.url?.startsWith('/api/')) {
          sendJson(outgoing, 404, { error: 'not found' });
          return;
        }
        const ip = clientIp(incoming);
        if (authThrottled(ip)) {
          sendJson(outgoing, 429, { error: '令牌尝试过于频繁，请 1 分钟后再试。' });
          return;
        }
        if (!authorized(incoming, url, options.token)) {
          recordAuthFailure(ip);
          sendJson(outgoing, 401, { error: 'unauthorized' });
          return;
        }
        clearAuthFailures(ip);

        if (incoming.method === 'GET' && url.pathname === '/api/config') {
          sendJson(outgoing, 200, publicConfig(options.getStored(), options.getTraffic()));
          return;
        }
        if (incoming.method === 'GET' && url.pathname === '/api/status') {
          sendJson(outgoing, 200, {
            version: SELFHOST_VERSION,
            traffic: options.getTraffic(),
            services: options.getServices?.() ?? []
          });
          return;
        }
        if (incoming.method === 'PUT' && url.pathname === '/api/config') {
          if (!options.unlockToken) {
            sendJson(outgoing, 403, { error: '此网关为只读状态屏：请在 NAS 控制台修改配置。' });
            return;
          }
          const unlockHeader = incoming.headers['x-admin-unlock'];
          if (typeof unlockHeader !== 'string' || unlockHeader !== options.unlockToken) {
            sendJson(outgoing, 403, { error: '编辑解锁令牌缺失或不正确。' });
            return;
          }
          const body = await readBody(incoming);
          let parsed: unknown;
          try {
            parsed = JSON.parse(body);
          } catch {
            sendJson(outgoing, 400, { error: '请求体必须是合法 JSON。' });
            return;
          }
          const record = parsed as Record<string, unknown>;
          const current = options.getStored();
          if (current) {
            // Optional fields omitted from the request keep their stored value.
            if (typeof record.password !== 'string' || record.password.trim() === '') {
              record.password = current.password;
            }
            if (record.trafficMonthlyThresholdGb === undefined) {
              record.trafficMonthlyThresholdGb = current.trafficMonthlyThresholdGb;
            }
            if (typeof record.sessionNamespace !== 'string' || record.sessionNamespace.trim() === '') {
              record.sessionNamespace = current.sessionNamespace;
            }
          }
          // 密码可为空（由环境变量 PASSWORD 提供）；三者皆无时维持"密码必填"语义。
          if (!(typeof record.password === 'string' && record.password.trim() !== '')
            && !process.env.PASSWORD?.trim()) {
            sendJson(outgoing, 400, { errors: ['NAS 密码不能为空。'] });
            return;
          }
          const { validateStoredConfig } = await import('./node-config');
          const result = validateStoredConfig(record);
          if (!result.ok) {
            sendJson(outgoing, 400, { errors: result.errors });
            return;
          }
          options.applyConfig(result.config);
          sendJson(outgoing, 200, publicConfig(options.getStored(), options.getTraffic()));
          return;
        }
        if (incoming.method === 'GET' && url.pathname === '/api/update/check') {
          const { latest, source } = await fetchLatestVersion();
          sendJson(outgoing, 200, latest
            ? {
                current: SELFHOST_VERSION,
                latest,
                upToDate: compareVersions(SELFHOST_VERSION, latest) >= 0,
                source
              }
            : { current: SELFHOST_VERSION, latest: null, upToDate: null, source: null });
          return;
        }
        if (incoming.method === 'POST' && url.pathname === '/api/update') {
          const requestPath = options.updateRequestPath ?? '/data/update-request';
          const pending = await stat(requestPath).then(() => true).catch(() => false);
          if (pending) {
            sendJson(outgoing, 409, { error: '已有更新正在进行，请稍候再试。' });
            return;
          }
          const payload = JSON.stringify({ requestedAt: new Date().toISOString(), from: SELFHOST_VERSION });
          await writeFile(requestPath, payload, 'utf8');
          options.logger.info({ event: 'update_requested', from: SELFHOST_VERSION });
          sendJson(outgoing, 202, { started: true, from: SELFHOST_VERSION });
          return;
        }
        if (incoming.method === 'GET' && url.pathname === '/api/update/status') {
          const requestPath = options.updateRequestPath ?? '/data/update-request';
          const statusPath = options.updateStatusPath ?? '/data/update-status.json';
          const pending = await stat(requestPath).then(() => true).catch(() => false);
          sendJson(outgoing, 200, {
            version: SELFHOST_VERSION,
            pending,
            lastUpdate: await readUpdateStatus(statusPath)
          });
          return;
        }
        sendJson(outgoing, 405, { error: 'method not allowed' });
      } catch (error) {
        options.logger.error({
          event: 'admin_request_failed',
          url: incoming.url,
          error: error instanceof Error ? error.message : String(error)
        });
        if (!outgoing.headersSent) {
          sendJson(outgoing, 500, { error: 'internal error' });
        } else {
          outgoing.destroy();
        }
      }
    })();
  });
}
