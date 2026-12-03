import { useState, type FormEvent } from 'react';
import { ArrowDownUp, Cloud, HardDrive, LoaderCircle, RefreshCw, Route, Unplug } from 'lucide-react';
import type { ProviderStatus } from '../../../application/console/contracts';
import { SELFHOST_VERSION } from '../../../selfhost-version';
import { compareVersions } from '../../../lib/semver';
import { apiPost, ConsoleApiError } from '../lib/api';
import { formatBytes, type ServerGatewayState } from '../lib/use-server-gateway';

const UPGRADE_DOC_URL = 'https://github.com/RunWang925/uglink-nas-selfhost-cfworker/blob/main/docs/nas-deployment.md#7-%E5%8D%87%E7%BA%A7';

type VersionBlockState = 'ok' | 'warn' | 'unknown' | 'info';

/** Inline Cloudflare credential form so the route page can connect/reconfigure in place. */
function CfConnectionForm({ csrfToken, onDone }: { csrfToken: string; onDone: () => void }) {
  const [accountId, setAccountId] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [workerName, setWorkerName] = useState('uglink-worker');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const canSubmit = accountId.trim().length === 32 && apiToken.trim().length >= 20 && workerName.trim().length > 0;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await apiPost('/api/connections/cloudflare', csrfToken, {
        accountId: accountId.trim(),
        apiToken: apiToken.trim(),
        workerName: workerName.trim()
      });
      setApiToken('');
      window.location.reload();
    } catch (err) {
      setApiToken('');
      setError(err instanceof ConsoleApiError
        ? (err.detail ? `${err.message}（${err.detail}）` : err.message)
        : err instanceof Error ? err.message : '连接失败，请稍后重试。');
      setBusy(false);
    }
  };

  return (
    <form className="route-card__cf-form" onSubmit={(event) => void submit(event)}>
      <label>Account ID<input value={accountId} onChange={(e) => setAccountId(e.target.value.trim().toLowerCase())} placeholder="32 位 Cloudflare Account ID" maxLength={32} autoComplete="off" spellCheck={false} /></label>
      <label>服务名称<input value={workerName} onChange={(e) => setWorkerName(e.target.value.toLowerCase())} placeholder="uglink-worker" maxLength={63} autoComplete="off" spellCheck={false} /></label>
      <label>API Token<input type="password" value={apiToken} onChange={(e) => setApiToken(e.target.value)} placeholder="粘贴 Cloudflare API Token" autoComplete="new-password" spellCheck={false} /></label>
      {error && <p className="route-manager-card__detail" style={{ color: '#a32d2d' }}>{error}</p>}
      <div className="route-card__actions">
        <button className="button button--primary" type="submit" disabled={!canSubmit || busy}>
          {busy ? <LoaderCircle className="spin" size={15} /> : <Cloud size={15} />} {busy ? '连接中…' : '连接 Cloudflare'}
        </button>
        <button className="button button--ghost" type="button" onClick={onDone}>取消</button>
      </div>
    </form>
  );
}

interface RouteManagerPanelProps {
  // Shared gateway state from the Dashboard: a single useServerGateway
  // instance keeps the route manager, service list and setup guide in sync
  // (configuring the gateway here must immediately unblock 服务与访问).
  server: ServerGatewayState;
  cfStatus: ProviderStatus;
  cfConnected: boolean;
  cfAccountIdSuffix?: string;
  csrfToken: string;
  onResetCf: () => void;
  resettingCf?: boolean;
}

export function RouteManagerPanel({ server, cfStatus, cfConnected, cfAccountIdSuffix, csrfToken, onResetCf, resettingCf }: RouteManagerPanelProps) {
  const traffic = server.status?.traffic;
  const [cfFormOpen, setCfFormOpen] = useState(false);
  // Only trust a version that came back from a successful pull/status request.
  // A stale baseUrl/token in localStorage must not trigger version checks.
  const serverVersion = server.status?.version ?? server.remote?.version;
  const latestVersion = server.latestVersion;
  const updateRunning = server.updatePhase === 'running';

  // Three-way comparison: console vs server gateway vs repo VERSION.
  // Show nothing until the gateway has actually been contacted (pulled=true),
  // so an untouched 自建 card never reports a version error.
  let verBlock: VersionBlockState | null = null;
  let verServerLower = false;
  if (server.pulled) {
    if (!serverVersion) {
      verBlock = 'unknown';
    } else if (compareVersions(serverVersion, SELFHOST_VERSION) < 0) {
      verBlock = 'warn';
      verServerLower = true;
    } else if (latestVersion && compareVersions(serverVersion, latestVersion) < 0) {
      verBlock = 'warn';
      verServerLower = true;
    } else if (latestVersion && compareVersions(SELFHOST_VERSION, latestVersion) < 0) {
      verBlock = 'info';
    } else {
      verBlock = 'ok';
    }
  }

  return (
    <div className="section-page section-page--route">
      <div className="page-heading">
        <div>
          <p className="eyebrow">双路线连接</p>
          <h1>线路管理</h1>
          <p>Cloudflare 与自建服务两条路线各自独立配置，可只配一条，也可以都配。服务走哪条线，取决于该线路是否已配置。</p>
        </div>
      </div>

      <div className="route-manager-grid">
        <section className="panel route-manager-card">
          <div className="route-manager-card__head">
            <span className="route-badge route-badge--cf"><Cloud size={13} /> Cloudflare</span>
            <span className="route-manager-card__state">
              <span className={`health-dot ${cfConnected ? 'health-dot--ok' : 'health-dot--pending'}`} />
              {cfConnected ? '已连接' : '未配置'}
            </span>
          </div>
          <p className="muted">{cfConnected
            ? <>当前 Account ID 尾号 <strong>···{cfAccountIdSuffix}</strong>，用于发布走 Cloudflare 路线的服务并管理访问域名。</>
            : '通过 Cloudflare Worker 提供域名访问（代理模式 / 绿联跳转）。配置 Account ID 与 API Token 后即可发布走此路线的服务。'}</p>
          {cfConnected && (
            <>
              {cfStatus.label && <p className="route-manager-card__detail">{cfStatus.label}</p>}
              {cfStatus.detail && <p className="route-manager-card__detail">{cfStatus.detail}</p>}
            </>
          )}
          {cfFormOpen ? (
            <CfConnectionForm csrfToken={csrfToken} onDone={() => setCfFormOpen(false)} />
          ) : (
            <div className="route-card__actions">
              {cfConnected ? (
                <>
                  <button className="button button--secondary" type="button" onClick={() => setCfFormOpen(true)}>
                    <Route size={15} /> 重新配置
                  </button>
                  <button className="button button--ghost" type="button" disabled={resettingCf} onClick={onResetCf}>
                    {resettingCf ? <Cloud size={15} className="spin" /> : <Cloud size={15} />} 断开 Cloudflare
                  </button>
                </>
              ) : (
                <button className="button button--secondary" type="button" onClick={() => setCfFormOpen(true)}>
                  <Route size={15} /> 连接 Cloudflare
                </button>
              )}
            </div>
          )}
          {cfConnected && !cfFormOpen && (
            <p className="muted" style={{ fontSize: 12, lineHeight: 1.6 }}>
              Token 只在服务端加密保存。需要更换凭据请点「重新配置」，要清除请点「断开」。
            </p>
          )}
        </section>

        <section className="panel route-manager-card">
          <div className="route-manager-card__head">
            <span className="route-badge route-badge--server"><HardDrive size={13} /> 自建服务</span>
            <span className="route-manager-card__state">
              <span className={`health-dot ${server.connected ? 'health-dot--ok' : 'health-dot--pending'}`} />
              {server.connected ? '已连接' : '未配置'}
            </span>
          </div>
          <p className="muted">通过自己服务器上的网关 IP:端口直连访问（代理模式 / 绿联跳转）。绿联账号与服务映射都保存在服务器网关上（/opt/uglink），地址与令牌只保存在本浏览器。</p>
          {server.remote?.configured && server.remote.uglinkId && (
            <p className="route-manager-card__detail">UGREENlink ID · {server.remote.uglinkId}</p>
          )}
          {verBlock === 'ok' && (
            <div className="ver-block ver-block--ok">
              <span className="ver-icon">✓</span>
              <span>控制台 <b>{SELFHOST_VERSION}</b> · 服务器网关 <b>{serverVersion}</b>{latestVersion ? ' · 仓库最新 ' + latestVersion : ''} · 版本一致</span>
            </div>
          )}
          {verBlock === 'warn' && (
            <div className="ver-block ver-block--warn">
              <span className="ver-icon">⚠️</span>
              <span>
                控制台 <b>{SELFHOST_VERSION}</b> · 服务器网关 <b>{serverVersion}</b>
                {latestVersion ? ' · 仓库最新 ' + latestVersion : ''} · 版本不一致，功能可能异常，请升级服务器网关
              </span>
              <button
                className="ver-link ver-link--button"
                type="button"
                disabled={updateRunning}
                onClick={() => void server.triggerUpdate()}
              >
                {updateRunning ? <LoaderCircle className="spin" size={13} /> : null}
                {updateRunning ? '更新中…' : '⟳ 一键更新服务器网关'}
              </button>
              <a className="ver-link" href={UPGRADE_DOC_URL} target="_blank" rel="noreferrer">📄 查看升级说明 ↗</a>
            </div>
          )}
          {verBlock === 'unknown' && (
            <div className="ver-block ver-block--unknown">
              <span className="ver-icon">❓</span>
              <span>控制台 <b>{SELFHOST_VERSION}</b> · 服务器网关版本未知（旧版网关未上报，建议升级后可自动对比）</span>
              <a className="ver-link" href={UPGRADE_DOC_URL} target="_blank" rel="noreferrer">📄 查看升级说明 ↗</a>
            </div>
          )}
          {verBlock === 'info' && (
            <div className="ver-block ver-block--info">
              <span className="ver-icon">⬆️</span>
              <span>控制台 <b>{SELFHOST_VERSION}</b> 低于仓库最新 <b>{latestVersion}</b>，NAS 端可按说明更新（服务器网关已是最新）</span>
              <a className="ver-link" href={UPGRADE_DOC_URL} target="_blank" rel="noreferrer">📄 查看升级说明 ↗</a>
            </div>
          )}
          {verBlock === 'warn' && verServerLower && server.updateMessage && (
            <p className={`route-manager-card__detail${server.updatePhase === 'failed' ? ' route-manager-card__version-warn' : ''}`} style={server.updatePhase === 'ok' ? { color: '#0f8a63' } : undefined}>
              {server.updateMessage}
            </p>
          )}
          <p className="muted" style={{ fontSize: 12 }}>
            填服务器地址与访问令牌即可；编辑权限默认与访问令牌相同（一键安装单令牌方案），无需另外填写。
          </p>
          <div className="route-card__fields">
            <label>服务器地址 <span className="req">*</span><input
              value={server.connection.baseUrl}
              onChange={(event) => server.persistConnection({ ...server.connection, baseUrl: event.target.value.trim() })}
              placeholder="http://123.45.67.89:9090"
              autoComplete="off"
            /></label>
            <label>访问令牌 <span className="req">*</span><input
              value={server.connection.adminToken}
              onChange={(event) => server.persistConnection({ ...server.connection, adminToken: event.target.value.trim() })}
              type="password"
              placeholder="一键安装输出的令牌"
              autoComplete="off"
            /></label>
          </div>
          {server.connected ? (
            <>
              <div className="route-card__actions">
                <button className="button button--secondary" type="button" disabled={server.busy === 'pull'} onClick={() => void server.pull()}>
                  {server.busy === 'pull' ? <ArrowDownUp className="spin" size={15} /> : <ArrowDownUp size={15} />} 连接服务器
                </button>
                <button className="button button--secondary" type="button" disabled={server.busy === 'status'} onClick={() => void server.refreshStatus()}>
                  {server.busy === 'status' ? <RefreshCw className="spin" size={15} /> : <RefreshCw size={15} />} 刷新状态
                </button>
                <button className="button button--ghost" type="button" onClick={() => server.disconnect()}>
                  <Unplug size={15} /> 断开连接
                </button>
              </div>
              <p className="muted" style={{ fontSize: 12, lineHeight: 1.6 }}>
                断开只清除本浏览器保存的地址与令牌，服务器网关上的配置和数据不会删除，重新填回地址与令牌即可恢复。
              </p>
            </>
          ) : (
            <p className="muted" style={{ fontSize: 12 }}>填写上方服务器地址与访问令牌后即可连接；本条路线可留空不用。</p>
          )}
          {server.message && (
            <p className="muted" style={{ color: server.message.kind === 'bad' ? '#a32d2d' : '#0f6e56' }}>{server.message.text}</p>
          )}
        </section>
      </div>

      <section className="panel">
        <div className="panel__heading panel__heading--row">
          <div className="panel__heading-text">
            <h2>自建服务流量统计</h2>
            <p>数据在服务器网关上统计，按月重置、重启不丢。Cloudflare 路线的流量由 Cloudflare 承担，不经过你的服务器。</p>
          </div>
        </div>
        {traffic ? (
          <div className="panel__body">
            <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap', marginBottom: 10 }}>
              <div><div className="muted">本月已用</div><div className="stat">{formatBytes(traffic.monthlyTotals.rx + traffic.monthlyTotals.tx)}</div></div>
              <div><div className="muted">历史累计</div><div className="stat">{formatBytes(traffic.allTime.rx + traffic.allTime.tx)}</div></div>
              <div><div className="muted">统计周期</div><div className="stat">{traffic.period}</div></div>
            </div>
            {traffic.thresholdExceeded && (
              <p style={{ color: '#854f0b', background: '#fff6e0', borderRadius: 10, padding: '10px 14px' }}>
                本月流量已超过预警阈值（{formatBytes(traffic.thresholdBytes ?? 0)}）。
              </p>
            )}
            <div className="table-scroll">
              <table className="traffic-table" role="table" aria-label="服务器流量统计">
                <thead>
                  <tr><th scope="col">服务</th><th scope="col">本月接收</th><th scope="col">本月发出</th><th scope="col">合计</th></tr>
                </thead>
                <tbody>
                  {(traffic.monthlyServices ?? []).length === 0 && (
                    <tr className="empty-row"><td colSpan={4}>暂无流量记录。</td></tr>
                  )}
                  {(traffic.monthlyServices ?? []).map((item) => (
                    <tr key={item.service}>
                      <td>{item.service}</td><td>{formatBytes(item.rx)}</td><td>{formatBytes(item.tx)}</td><td>{formatBytes(item.rx + item.tx)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="panel__body">
            <p className="muted">配置自建服务的服务器地址与访问令牌后即可查看流量统计。</p>
          </div>
        )}
      </section>
    </div>
  );
}
