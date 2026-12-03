import { DeploymentOverlay } from './DeploymentOverlay';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Eye,
  EyeOff,
  HardDrive,
  LoaderCircle,
  LockKeyhole,
  Route,
  ServerCog,
  ShieldCheck,
  TriangleAlert,
  X
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, apiPost, ConsoleApiError } from '../lib/api';
import type {
  BootstrapResponse,
  PersistedConfigurationState
} from '../../../application/console/contracts';
import { defaultConfig } from '../../../domain/configuration/defaults';
import {
  servicesRequiringSynchronization
} from '../../../domain/configuration/change-set';
import type { UglinkConfig } from '../../../domain/configuration/model';
import { SELFHOST_VERSION } from '../../../selfhost-version';
import {
  configsEqual,
  validateUglinkConfig,
  type ValidationResponse
} from '../../../domain/configuration/validation';
import type {
  DeploymentJob,
  DeploymentMode,
  DiagnosticLogResponse,
  ServiceHealthResponse
} from '../../../domain/deployment/model';
import { Brand, VersionBadge } from './Brand';
import { DiagnosticsPage } from './DiagnosticsPage';
import { DataManagement } from './DataManagement';
import { RouteManagerPanel } from './ServerGatewayPanel';
import { ProviderBadge, SelfHostBadge } from './ProviderBadge';
import { SelectMenu, type SelectMenuOption } from './SelectMenu';
import { UnifiedServiceList, validateUnifiedServices } from './UnifiedServiceList';
import { useServerGateway } from '../lib/use-server-gateway';

type Section = 'services' | 'access' | 'server' | 'diagnostics' | 'security';

// Deploy-time health results are cached in the browser so a page reload shows
// the last known result immediately. On each console open we silently re-check
// in the background (no "checking" spinner); failing services keep getting
// re-checked about once a minute until they recover.
const PUBLISHED_HEALTH_KEY = 'uglink:published-health:v1';
function loadCachedHealth(): ServiceHealthResponse | undefined {
  try {
    const raw = window.localStorage.getItem(PUBLISHED_HEALTH_KEY);
    if (!raw) return undefined;
    const value = JSON.parse(raw) as ServiceHealthResponse;
    if (typeof value?.checkedAt !== 'string' || !Array.isArray(value?.services)) return undefined;
    return value;
  } catch { return undefined; }
}
function saveCachedHealth(health: ServiceHealthResponse): void {
  try { window.localStorage.setItem(PUBLISHED_HEALTH_KEY, JSON.stringify(health)); } catch { /* storage disabled */ }
}
function clearCachedHealth(): void {
  try { window.localStorage.removeItem(PUBLISHED_HEALTH_KEY); } catch { /* storage disabled */ }
}

const THROTTLE_OPTIONS: readonly SelectMenuOption<string>[] = [
  { value: '0', label: '关闭（点击秒跳）' },
  { value: '1', label: '1 分钟' },
  { value: '3', label: '3 分钟' },
  { value: '5', label: '5 分钟（默认）' },
  { value: '10', label: '10 分钟' },
  { value: '30', label: '30 分钟' }
];

const REUSE_OPTIONS: readonly SelectMenuOption<string>[] = [
  { value: '0', label: '关闭（每次重新登录）' },
  { value: '5', label: '5 分钟' },
  { value: '15', label: '15 分钟' },
  { value: '30', label: '30 分钟（默认）' },
  { value: '60', label: '60 分钟' }
];

interface DashboardProps {
  bootstrap: BootstrapResponse;
  onConnectionReset: () => void;
}

const SECTION_COPY: Record<Section, { label: string; description: string; group: 'cloudflare' | 'server' | 'common' }> = {
  access: { label: '服务与访问', description: '一个服务一个框 · 框里列出所有访问记录', group: 'common' },
  services: { label: 'NAS 连接', description: 'UGREENlink ID · 登录凭据 · 验证连接', group: 'common' },
  server: { label: '线路管理', description: 'Cloudflare 与自建服务的连接配置 · 流量与状态', group: 'common' },
  diagnostics: { label: '故障诊断', description: 'Cloudflare 路线的运行输出、网络日志与操作记录', group: 'cloudflare' },
  security: { label: '权限与安全', description: '控制台访问密码 · 本地配置备份', group: 'common' }
};

function errorMessage(error: unknown): string {
  if (error instanceof ConsoleApiError) {
    return error.detail ? `${error.message}（${error.detail}）` : error.message;
  }
  return error instanceof Error ? error.message : '发生了未知错误。';
}

interface NasVerificationResult {
  kind: 'success' | 'error';
  message: string;
}

interface NasConnectionPanelProps {
  config: UglinkConfig;
  onChange: (config: UglinkConfig) => void;
  password: string;
  setPassword: (password: string) => void;
  verifying: boolean;
  verification?: NasVerificationResult;
  onVerify: () => void;
}

function NasConnectionPanel({
  config,
  onChange,
  password,
  setPassword,
  verifying,
  verification,
  onVerify
}: NasConnectionPanelProps) {
  const [passwordVisible, setPasswordVisible] = useState(false);
  return (
    <section className="panel config-panel">
      <div className="panel__heading">
        <div>
          <p className="eyebrow">NAS 连接</p>
          <h2>NAS 连接信息</h2>
          <p>用于连接绿联云中的 NAS 服务（两条路线共用同一台 NAS）。</p>
        </div>
        <span className="panel__meta"><LockKeyhole size={15} /> 密码不会保存在本机</span>
      </div>
      <div className="form-grid">
        <label className="field field--wide">
          <span>UGREENlink ID <em>UGLINK_ID</em></span>
          <input
            value={config.uglink.id}
            onChange={(event) => onChange({
              ...config,
              uglink: { ...config.uglink, id: event.target.value }
            })}
            placeholder="例如 northedge"
            autoComplete="off"
          />
          <small>即 https://ug.link/ 后的设备 ID；运行时会自动发现当前中继地址。</small>
        </label>
        <label className="field">
          <span>登录用户名 <em>USERNAME</em></span>
          <input
            value={config.uglink.username}
            onChange={(event) => onChange({
              ...config,
              uglink: { ...config.uglink, username: event.target.value }
            })}
            placeholder="NAS 登录用户名"
            autoComplete="username"
          />
        </label>
        <label className="field">
          <span>登录密码 <em>PASSWORD</em></span>
          <div className="password-field">
            <input
              id="nas-password"
              type={passwordVisible ? 'text' : 'password'}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="首次发布时填写"
              autoComplete="new-password"
            />
            <button
              className="password-field__toggle"
              type="button"
              aria-label={passwordVisible ? '隐藏密码' : '显示密码'}
              aria-pressed={passwordVisible}
              aria-controls="nas-password"
              title={passwordVisible ? '隐藏密码' : '显示密码'}
              onClick={(event) => {
                event.preventDefault();
                setPasswordVisible((visible) => !visible);
              }}
            >
              {passwordVisible
                ? <EyeOff size={17} aria-hidden="true" />
                : <Eye size={17} aria-hidden="true" />}
            </button>
          </div>
          <small>首次发布时必填；以后留空则保留当前密码。</small>
        </label>
        <div className="field">
          <span>登录节流 <em>同一服务登录后的冷却时间</em></span>
          <SelectMenu
            ariaLabel="登录节流时间"
            value={String(config.uglink.loginThrottleMinutes ?? 5)}
            options={THROTTLE_OPTIONS}
            onChange={(value) => {
              const minutes = Number(value);
              if (minutes === 0 && !window.confirm(
                '关闭登录节流后，同一服务被访问时会立刻重新登录绿联，不再等待冷却。\n\n'
                + '个人自用问题不大；但如果把链接分享出去、多人同时访问，短时间内会频繁登录绿联，可能触发风控导致二次验证或临时锁定。\n\n确定要关闭吗？'
              )) return;
              onChange({
                ...config,
                uglink: { ...config.uglink, loginThrottleMinutes: minutes }
              });
            }}
          />
          <small>绿联跳转模式下，同一服务登录成功后保持的冷却时间，防止他人访问时频繁登录。默认 5 分钟。</small>
        </div>
        <div className="field">
          <span>票据复用 <em>同一浏览器重复打开免登录时长</em></span>
          <SelectMenu
            ariaLabel="票据复用时长"
            value={String(config.uglink.ticketReuseMinutes ?? 30)}
            options={REUSE_OPTIONS}
            onChange={(value) => {
              const minutes = Number(value);
              if (minutes === 0 && !window.confirm(
                '关闭票据复用后，每次打开服务都会重新登录绿联，即使你刚刚才打开过。\n\n'
                + '这会明显增加登录次数，容易触发绿联风控。仅建议调试时使用。\n\n确定要关闭吗？'
              )) return;
              onChange({
                ...config,
                uglink: { ...config.uglink, ticketReuseMinutes: minutes }
              });
            }}
          />
          <small>同一浏览器在此时长内重复打开同一服务，直接复用票据、无需再次登录。默认 30 分钟。</small>
        </div>
      </div>
      <div className="nas-verify">
        <button className="button button--primary" type="button" disabled={verifying} onClick={onVerify}>
          {verifying ? <LoaderCircle className="spin" size={16} /> : null} ✔ 验证连接
        </button>
        <span className="muted nas-verify__note">
          验证会用上面的凭据登录一次绿联 NAS；因绿联有登录保护，请勿频繁点击（每次约间隔 5 分钟）。
        </span>
      </div>
      {verification && (
        <div className={`verify-result verify-result--${verification.kind}`} role="status">
          <span className="verify-result__icon">{verification.kind === 'success' ? '✓' : '!'}</span>
          <div>
            <strong>{verification.kind === 'success' ? '连接成功' : '连接失败'}</strong>
            <p>{verification.message}</p>
          </div>
        </div>
      )}
    </section>
  );
}

function SetupGuide({ serverMode, routeDone, nasDone, onConfigureRoute, onConnectNas }: { serverMode: boolean; routeDone: boolean; nasDone: boolean; onConfigureRoute: () => void; onConnectNas: () => void }) {
  const allDone = routeDone && nasDone;
  return (
    <section className="panel setup-guide">
      <div className="panel__heading">
        <div>
          <p className="eyebrow">首次配置引导</p>
          <h2>{allDone ? '配置已就绪，可以添加服务了' : '先完成下面两步，再回来添加服务'}</h2>
          <p>顺序是：配置访问路线 → 连接绿联 NAS → 添加服务。第 2 步不依赖第 1 步。</p>
        </div>
      </div>
      <div className="setup-guide__steps">
        <div className={`setup-step${routeDone ? ' is-done' : ''}`}>
          <span className="setup-step__num">{routeDone ? '✓' : '1'}</span>
          <div className="setup-step__txt">
            <strong>配置访问路线{routeDone ? '（已完成）' : ''}</strong>
            <p>选择通过 Cloudflare、自建服务，或两者都配置。服务最终走哪条线取决于这里。</p>
          </div>
          <button className="button button--secondary button--compact" type="button" onClick={onConfigureRoute}>前往「线路管理」</button>
        </div>
        {serverMode ? (
          <div className={`setup-step${nasDone ? ' is-done' : ''}`}>
            <span className="setup-step__num">{nasDone ? '✓' : '2'}</span>
            <div className="setup-step__txt">
              <strong>在服务器网关连接绿联 NAS{nasDone ? '（已完成）' : ''}</strong>
              <p>自建模式下绿联凭据保存在服务器网关上：在线路管理的网关卡片填好地址与令牌，网关会自动带回 UGREENlink ID。绿联登录有短信/扫码风控时需要本人确认一次。</p>
            </div>
            <button className="button button--secondary button--compact" type="button" onClick={onConfigureRoute}>前往「线路管理」</button>
          </div>
        ) : (
          <div className={`setup-step${nasDone ? ' is-done' : ''}`}>
            <span className="setup-step__num">{nasDone ? '✓' : '2'}</span>
            <div className="setup-step__txt">
              <strong>连接绿联 NAS{nasDone ? '（已完成）' : ''}</strong>
              <p>填写 UGREENlink ID 与登录账号，可用「验证连接」确认凭据有效。此步只连绿联官方接口，不依赖第 1 步。</p>
            </div>
            <button className="button button--secondary button--compact" type="button" onClick={onConnectNas}>前往「NAS 连接」</button>
          </div>
        )}
        <div className={`setup-step${allDone ? '' : ' is-locked'}`}>
          <span className="setup-step__num">3</span>
          <div className="setup-step__txt">
            <strong>添加服务</strong>
            <p>{allDone ? '两步都已完成，下方就是服务列表，点「添加记录」即可。' : '上面两步完成后，这里会变成正常的服务列表，点「添加记录」即可。'}</p>
          </div>
          {!allDone && <span className="setup-step__lock">🔒 待前两步完成</span>}
        </div>
      </div>
    </section>
  );
}

interface SecurityPageProps {
  bootstrap: BootstrapResponse;
  config: UglinkConfig;
  resetting: boolean;
  onReset: () => void;
  onRestored: (bootstrap: BootstrapResponse) => void;
}

function ConsolePasswordCard({ bootstrap }: { bootstrap: BootstrapResponse }) {
  const needsSetup = bootstrap.authState === 'needs_setup';
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(false);
  const mismatch = Boolean(confirm) && next !== confirm;
  const canSubmit = !busy && next.length >= 6 && (needsSetup || Boolean(current)) && !mismatch;

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await apiPost('/api/auth/change-password', bootstrap.csrfToken, {
        currentPassword: current,
        newPassword: next
      });
      setDone(true);
      setCurrent('');
      setNext('');
      setConfirm('');
      window.setTimeout(() => setDone(false), 4000);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel security-card">
      <span className="security-card__icon security-card__icon--orange"><LockKeyhole size={21} /></span>
      <div>
        <h2>控制台访问密码</h2>
        <p>{needsSetup
          ? '还没有设置访问密码。设置后，其他浏览器或陌生访客打开控制台都需要先输入密码。'
          : <>已开启访问保护。修改密码后，其他已登录的浏览器会自动失效，需要重新输入。</>}</p>
      </div>
      <div className="route-card__fields">
        {!needsSetup && (
          <label>当前密码<input
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
          /></label>
        )}
        <label>{needsSetup ? '设置新密码（至少 6 位）' : '新密码（至少 6 位）'}<input
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(event) => setNext(event.target.value)}
        /></label>
        <label>确认新密码<input
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(event) => setConfirm(event.target.value)}
        /></label>
        {mismatch && <p className="form-error">两次输入的新密码不一致。</p>}
        {error && <p className="form-error">{error}</p>}
        {done && <p className="muted" style={{ color: '#0f6e56' }}>访问密码已更新，当前会话保持登录。</p>}
      </div>
      <div className="security-card__actions">
        <button className="button button--secondary" type="button" disabled={!canSubmit} onClick={() => void submit()}>
          {busy ? <LoaderCircle className="spin" size={15} /> : <LockKeyhole size={15} />} {needsSetup ? '设置访问密码' : '修改访问密码'}
        </button>
      </div>
      <p className="muted" style={{ fontSize: 12, lineHeight: 1.6 }}>
        忘记密码时，可在部署配置的 environment 中加入 <code>UGLINK_CONSOLE_PASSWORD=新密码</code> 重建容器即可重置。
      </p>
    </section>
  );
}

function SecurityPage({ bootstrap, config, onRestored }: Omit<SecurityPageProps, 'resetting' | 'onReset'>) {
  return (
    <div className="section-page">
      <div className="page-heading">
        <div><p className="eyebrow">凭据与数据</p><h1>权限与安全</h1><p>管理控制台访问密码与本地配置的加密备份。</p></div>
      </div>
      <div className="security-grid">
        <ConsolePasswordCard bootstrap={bootstrap} />
        <DataManagement
          csrfToken={bootstrap.csrfToken}
          config={config}
          onRestored={onRestored}
        />
      </div>
    </div>
  );
}

export function Dashboard({ bootstrap, onConnectionReset }: DashboardProps) {
  const accessMode = bootstrap.accessMode;
  const isServerMode = accessMode === 'server';
  const target = bootstrap.target;
  const initialConfiguration = useMemo(() => {
    const deployed = bootstrap.configuration?.deployed || defaultConfig();
    return {
      deployed,
      config: bootstrap.configuration?.draft || deployed
    };
  }, [bootstrap.configuration]);
  const [section, setSection] = useState<Section>('access');
  const [config, setConfig] = useState<UglinkConfig>(() => initialConfiguration.config);
  const [savedConfig, setSavedConfig] = useState<UglinkConfig>(() => initialConfiguration.deployed);
  const [password, setPassword] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verification, setVerification] = useState<NasVerificationResult>();
  const [saving, setSaving] = useState(false);
  const [job, setJob] = useState<DeploymentJob>();
  const [showDeploymentOverlay, setShowDeploymentOverlay] = useState(false);
  const [deploymentError, setDeploymentError] = useState<string>();
  const closeDeploymentOverlay = useCallback(() => setShowDeploymentOverlay(false), []);
  const [deploymentConfig, setDeploymentConfig] = useState<UglinkConfig>();
  const [deploymentServiceHostnames, setDeploymentServiceHostnames] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [publishedHealth, setPublishedHealth] = useState<ServiceHealthResponse | undefined>(loadCachedHealth);
  // Silent background re-check: never shown as a spinner. Kept false on purpose.
  const [checkingHealth] = useState(false);
  const [healthCheckError, setHealthCheckError] = useState<string>();
  const [recheckingHostname, setRecheckingHostname] = useState<string>();
  const [cfZones, setCfZones] = useState<import('./UnifiedServiceList').CfZone[]>([]);
  const [diagnostics, setDiagnostics] = useState<DiagnosticLogResponse>({ entries: [] });
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState<string>();
  const [focusedHostname, setFocusedHostname] = useState<string>();
  const [busy, setBusy] = useState<'deploy'>();
  const [resettingConnection, setResettingConnection] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; message: string }>();
  const [workerBannerDismissed, setWorkerBannerDismissed] = useState(false);
  const workerStale = Boolean(target) && bootstrap.workerUpToDate === false && !workerBannerDismissed;
  const autosaveReady = useRef(false);
  const autosaveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const hasPublishedServices = savedConfig.services.some((service) => service.enabled !== false);

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }, [section]);

  useEffect(() => {
    if (isServerMode) return undefined;
    if (!autosaveReady.current) {
      autosaveReady.current = true;
      return undefined;
    }
    const timer = window.setTimeout(() => {
      autosaveQueue.current = autosaveQueue.current
        .catch(() => undefined)
        .then(() => apiPost<PersistedConfigurationState>(
          '/api/configuration/draft',
          bootstrap.csrfToken,
          { config }
        ))
        .catch((error) => setNotice({
          type: 'error',
          message: `配置自动保存失败：${errorMessage(error)}`
        }));
    }, 500);
    return () => window.clearTimeout(timer);
  }, [bootstrap.csrfToken, config]);

  const loadDiagnostics = useCallback(async (showLoading = true) => {
    if (showLoading) setDiagnosticsLoading(true);
    setDiagnosticsError(undefined);
    try {
      setDiagnostics(await apiGet<DiagnosticLogResponse>('/api/diagnostics'));
    } catch (error) {
      setDiagnosticsError(errorMessage(error));
    } finally {
      if (showLoading) setDiagnosticsLoading(false);
    }
  }, []);

  const refreshDiagnostics = useCallback(() => loadDiagnostics(false), [loadDiagnostics]);

  // Silent background check: no spinner, no error banner. Merges results for
  // the currently published services into the cached health snapshot.
  const silentHealthCheck = useCallback(async (publishedConfig: UglinkConfig): Promise<boolean> => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const health = await apiPost<ServiceHealthResponse>(
        '/api/services/health', bootstrap.csrfToken, { config: publishedConfig }, { signal: controller.signal }
      );
      const activeServices = publishedConfig.services.filter((service) => service.enabled !== false);
      const byHostname = new Map(
        health.services.map((service) => [service.hostname.trim().toLowerCase(), service])
      );
      const next: ServiceHealthResponse = {
        checkedAt: new Date().toISOString(),
        services: activeServices.flatMap((service) => {
          const found = byHostname.get(service.hostname.trim().toLowerCase());
          return found ? [found] : [];
        })
      };
      setPublishedHealth(next);
      saveCachedHealth(next);
      return next.services.some((service) => !service.healthy);
    } catch {
      // Keep the last known result; a failed probe must not wipe the cache.
      return false;
    } finally {
      window.clearTimeout(timeout);
    }
  }, [bootstrap.csrfToken]);

  // Re-check a single service on demand (triggered by clicking an error chip).
  // Probes only the clicked service, then merges that one result into the
  // cached snapshot so the other services keep their last known status.
  const recheckService = useCallback(async (hostname: string): Promise<void> => {
    if (recheckingHostname) return;
    const target = savedConfig.services.find((service) => (
      service.enabled !== false && service.hostname.trim().toLowerCase() === hostname.trim().toLowerCase()
    ));
    if (!target) return;
    const singleConfig: UglinkConfig = { ...savedConfig, services: [target] };
    setRecheckingHostname(hostname);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const health = await apiPost<ServiceHealthResponse>(
        '/api/services/health', bootstrap.csrfToken, { config: singleConfig }, { signal: controller.signal }
      );
      const checked = health.services[0];
      if (checked) {
        setPublishedHealth((current) => {
          const others = (current?.services || []).filter(
            (service) => service.hostname.trim().toLowerCase() !== hostname.trim().toLowerCase()
          );
          const next: ServiceHealthResponse = {
            checkedAt: new Date().toISOString(),
            services: [...others, checked]
          };
          saveCachedHealth(next);
          return next;
        });
      }
    } catch {
      // Keep the last known result; a failed probe must not wipe the cache.
    } finally {
      window.clearTimeout(timeout);
      setRecheckingHostname(undefined);
    }
  }, [bootstrap.csrfToken, savedConfig, recheckingHostname]);

  // Pull the account's CF zones once (best-effort) for the domain picker.
  // CF zones are needed whenever a Cloudflare target exists, even in server
  // mode (dual-route setups still manage CF services on the access page).
  useEffect(() => {
    if (!target) return;
    let active = true;
    apiGet<{ zones: import('./UnifiedServiceList').CfZone[] }>('/api/cloudflare/zones')
      .then((result) => { if (active) setCfZones(Array.isArray(result?.zones) ? result.zones : []); })
      .catch(() => { if (active) setCfZones([]); });
    return () => { active = false; };
  }, [target]);

  // On console open, check once; while any published service is unhealthy,
  // keep re-checking silently about once a minute until all recover.
  // Run whenever a Cloudflare target exists — including server mode, where
  // dual-route setups still expose CF services that need a fresh status.
  useEffect(() => {
    if (!target || !hasPublishedServices) return undefined;
    // Do not fight an in-flight deployment; its own job effect owns the result.
    if (job && job.phase !== 'healthy' && job.phase !== 'failed') return undefined;

    let active = true;
    let timer: number | undefined;
    const run = async () => {
      const stillFailing = await silentHealthCheck(savedConfig);
      if (active && stillFailing) timer = window.setTimeout(() => { void run(); }, 60_000);
    };
    void run();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [target, hasPublishedServices, savedConfig, silentHealthCheck, job?.phase]);

  useEffect(() => {
    if (section === 'diagnostics') void loadDiagnostics();
  }, [loadDiagnostics, section]);

  useEffect(() => {
    if (!job || job.phase === 'healthy' || job.phase === 'failed') return undefined;
    let active = true;
    const timer = window.setTimeout(() => {
      void apiGet<DeploymentJob>(`/api/deployments/${job.id}`)
        .then((nextJob) => active && setJob(nextJob))
        .catch((error) => {
          if (!active) return;
          const message = `无法确认部署结果：${errorMessage(error)}。请检查诊断或刷新页面确认状态。`;
          setNotice({ type: 'error', message });
          if (job.mode === 'overwrite') setDeploymentError(message);
        });
    }, 2_500);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [job]);

  useEffect(() => {
    if (!job) return;
    setPublishedHealth((current) => {
      const previousByHostname = new Map(
        (current?.services || []).map((service) => [service.hostname.toLowerCase(), service])
      );
      const deploymentByHostname = new Map(
        job.services.map((service) => [service.hostname.toLowerCase(), service])
      );
      const activeServices = (deploymentConfig?.services || [])
        .filter((service) => service.enabled !== false);
      const next: ServiceHealthResponse = {
        checkedAt: job.updatedAt,
        services: activeServices.flatMap((service) => {
          const hostname = service.hostname.trim().toLowerCase();
          const result = deploymentByHostname.get(hostname) || previousByHostname.get(hostname);
          return result ? [result] : [];
        })
      };
      saveCachedHealth(next);
      return next;
    });
    if (job.phase === 'healthy' || job.phase === 'failed') void loadDiagnostics(false);
  }, [deploymentConfig, job, loadDiagnostics]);

  const visibleValidation = useMemo(() => {
    const result = validateUglinkConfig(config);
    if (target) return result;
    // Server-only mode: nothing gets published to Cloudflare, and the gateway
    // keeps its own NAS credentials, so missing console-side UGREENlink
    // credentials (their panel is hidden here) must not block saving mappings.
    const blocking = result.checks.filter((check) => check.level === 'error' && check.id !== 'uglink-id' && check.id !== 'username');
    return { valid: blocking.length === 0, checks: result.checks };
  }, [config, target]);
  const hasConfigChanges = !configsEqual(config, savedConfig);
  const hasChanges = hasConfigChanges || password.length > 0;
  const server = useServerGateway(bootstrap.csrfToken);
  const unifiedIssues = useMemo(
    () => validateUnifiedServices(config, server.mappings),
    [config, server.mappings]
  );
  const serverBlocked = unifiedIssues.serverChannelErrors.size > 0 || unifiedIssues.groupErrors.size > 0;
  // NAS 连接是否就绪：Cloudflare 模式看控制台里的绿联凭据；自建模式凭据在网关上，网关已连接即视为就绪。
  const nasConnected = server.connected || Boolean(config.uglink.id.trim() && config.uglink.username.trim());
  const showSetupGuide = !hasPublishedServices && ((!target && !server.connected) || !nasConnected);

  const changeConfig = (nextConfig: UglinkConfig) => {
    setConfig(nextConfig);
  };

  const verifyNas = async () => {
    const id = config.uglink.id.trim();
    const username = config.uglink.username.trim();
    if (!id || !username) {
      setVerification({ kind: 'error', message: '请先填写 UGREENlink ID 和登录用户名。' });
      return;
    }
    if (!password.trim()) {
      setVerification({ kind: 'error', message: '需要先填密码才能验证连接。' });
      return;
    }
    setVerifying(true);
    setVerification(undefined);
    try {
      await apiPost<{ ok: true }>('/api/nas/verify', bootstrap.csrfToken, { id, username, password });
      setVerification({ kind: 'success', message: '连接成功，已用该账号完成绿联登录握手，凭据有效。' });
    } catch (error) {
      setVerification({ kind: 'error', message: errorMessage(error) });
    } finally {
      setVerifying(false);
    }
  };

  const deployConfiguration = async (nextConfig: UglinkConfig, mode: DeploymentMode, force = false): Promise<boolean> => {
    if (busy === 'deploy' || showDeploymentOverlay) return false;
    if (mode === 'publish' && !hasChanges && !force) return true;
    setDeploymentError(undefined);
    if (mode === 'overwrite') setShowDeploymentOverlay(true);
    setHealthCheckError(undefined);
    setBusy('deploy');
    setJob(undefined);
    setDeploymentConfig(nextConfig);
    setDeploymentServiceHostnames(new Set(
      servicesRequiringSynchronization(savedConfig, nextConfig, {
        forceAll: mode === 'overwrite' || password.length > 0
      }).map((service) => service.hostname.trim().toLowerCase())
    ));
    setNotice(undefined);
    try {
      const checked = await apiPost<ValidationResponse>('/api/validate', bootstrap.csrfToken, { config: nextConfig });
      if (!checked.valid) {
        setDeploymentError('配置检查未通过，尚未发布任何修改。');
        setNotice({ type: 'error', message: '配置检查未通过，尚未发布任何修改。' });
        return false;
      }
      const created = await apiPost<DeploymentJob>('/api/deploy', bootstrap.csrfToken, {
        config: nextConfig,
        mode,
        ...(mode === 'publish' && password ? { password } : {})
      });
      setDeploymentServiceHostnames(new Set(
        created.services.map((service) => service.hostname.trim().toLowerCase())
      ));
      setJob(created);
      void loadDiagnostics(false);
      if (created.phase === 'failed') {
        setNotice({ type: 'error', message: created.message });
        return false;
      }
      if (mode === 'publish') {
        setSavedConfig(nextConfig);
        setPassword('');
        if (force) setWorkerBannerDismissed(true);
      }
      return true;
    } catch (error) {
      setDeploymentError(`无法确认部署结果：${errorMessage(error)}。请检查诊断后再操作。`);
      setNotice({ type: 'error', message: errorMessage(error) });
      return false;
    } finally {
      setBusy(undefined);
    }
  };

  const reset = () => {
    setConfig(savedConfig);
    setPassword('');
    server.resetMappings();
    setNotice({ type: 'success', message: '未发布的本地修改已撤销。' });
  };

  const saveAll = async () => {
    if (saving || busy || server.busy === 'push') return;
    if (unifiedIssues.hasErrors || !visibleValidation.valid) {
      setNotice({ type: 'error', message: '配置需要修正，暂不能保存。' });
      return;
    }
    setSaving(true);
    let saved = true;
    try {
      if (target && hasChanges) saved = await deployConfiguration(config, 'publish');
      if (saved && server.dirty) {
        if (!server.connected || serverBlocked) {
          setNotice({ type: 'error', message: '自建服务线路未就绪或存在待修正项，暂不能同步。' });
          saved = false;
        } else {
          saved = await server.push();
          // Surface the gateway's rejection reason here too — the detailed
          // message otherwise only appears on the route manager page.
          if (!saved && server.message?.kind === 'bad') {
            setNotice({ type: 'error', message: server.message.text });
          }
        }
      }
      if (saved) setNotice({ type: 'success', message: '已保存' });
    } finally {
      setSaving(false);
    }
  };

  const lockConsole = async () => {
    try {
      await apiPost<{ status: string }>('/api/auth/logout', bootstrap.csrfToken);
    } catch {
      // Even if the request fails, reloading re-reads auth state from server.
    }
  };

  const resetConnection = async () => {
    setResettingConnection(true);
    setNotice(undefined);
    try {
      await apiPost<{ ok: true }>('/api/connections/cloudflare/reset', bootstrap.csrfToken);
      clearCachedHealth();
      onConnectionReset();
    } catch (error) {
      setNotice({ type: 'error', message: errorMessage(error) });
      setResettingConnection(false);
    }
  };

  const allNavItems: Array<{ id: Section; icon: typeof ServerCog }> = [
    { id: 'access', icon: ServerCog },
    { id: 'services', icon: HardDrive },
    { id: 'server', icon: Route },
    { id: 'diagnostics', icon: TriangleAlert },
    { id: 'security', icon: ShieldCheck }
  ];
  // Hide Cloudflare-dependent panels only when CF is truly absent, so a
  // dual-route user (server selected but CF configured) can still manage the
  // NAS credentials their Cloudflare ticket services rely on.
  const navItems = target
    ? allNavItems
    : allNavItems.filter((item) => item.id === 'access' || item.id === 'server' || item.id === 'security');
  const currentErrorCount = (publishedHealth?.services.filter((service) => !service.healthy).length || 0)
    + (healthCheckError ? 1 : 0);

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-header__brand">
          <Brand compact hideVersion />
          <VersionBadge compact />
        </div>
        <div className="app-header__providers">
          {target && <ProviderBadge status={bootstrap.providers.cloudflare} />}
          {server.connected && <SelfHostBadge connected />}
        </div>
      </header>

      <nav className="mobile-section-nav" aria-label="控制台分区">
        {navItems.map(({ id }) => (
          <button key={id} type="button" className={section === id ? 'is-active' : ''} onClick={() => setSection(id)}>
            {SECTION_COPY[id].label}
            {id === 'diagnostics' && currentErrorCount > 0 && <em className="nav-alert-count">{currentErrorCount}</em>}
          </button>
        ))}
      </nav>

      <div className="app-layout">
        <aside className="app-sidebar">
          <nav aria-label="控制台导航">
            {navItems.map(({ id, icon: Icon }) => (
              <button key={id} type="button" className={section === id ? 'is-active' : ''} onClick={() => setSection(id)}>
                <Icon size={18} />
                <span>{SECTION_COPY[id].label}{id === 'diagnostics' && currentErrorCount > 0 && <em className="nav-alert-count">{currentErrorCount}</em>}</span>
                {section === id && <ChevronRight size={15} />}
              </button>
            ))}
          </nav>
          <div className="sidebar-target">
            <p className="eyebrow">发布目标</p>
            {target && (
              <div className="sidebar-target__row">
                <div><span className="health-dot health-dot--ok" /><strong>{target.workerName}</strong></div>
                <small>Cloudflare · Account ID ···{target.accountIdSuffix}</small>
              </div>
            )}
            {server.connected && (
              <div className="sidebar-target__row">
                <div><span className="health-dot health-dot--ok" /><strong>自建服务网关</strong></div>
                <small>{server.connection.baseUrl || 'IP:端口'} · IP 直连</small>
              </div>
            )}
            {!target && !server.connected && (
              <div className="sidebar-target__row">
                <div><span className="health-dot health-dot--pending" /><strong>尚未配置路线</strong></div>
                <small>到「线路管理」连接 Cloudflare 或自建服务</small>
              </div>
            )}
          </div>
          <button
            className="sidebar-lock"
            type="button"
            title="锁定控制台（下次打开需重新输入访问密码）"
            onClick={() => void lockConsole().then(() => window.location.reload())}
          >
            <LockKeyhole size={14} /> 锁定控制台
          </button>
        </aside>

        <main className="app-main">
          {workerStale && (
            <div className="worker-version-banner" role="status">
              <div className="worker-version-banner__text">
                <strong>线上 Worker 版本落后</strong>
                <span>
                  Worker 当前为 {bootstrap.workerVersion || '旧版（无版本信息）'}，控制台为 {SELFHOST_VERSION}。
                  旧 Worker 缺少票据秒跳等修复，建议点右侧按钮用当前配置重新发布。
                </span>
              </div>
              <div className="worker-version-banner__actions">
                <button
                  className="button button--primary"
                  type="button"
                  disabled={Boolean(busy) || saving}
                  onClick={() => void deployConfiguration(savedConfig, 'publish', true)}
                >⟳ 重新发布 Worker</button>
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => setWorkerBannerDismissed(true)}
                >忽略</button>
              </div>
            </div>
          )}
          {section === 'access' ? (
            <div className="section-page">
              <div className="page-heading page-heading--compact">
                <div>
                  <p className="eyebrow">统一服务列表</p>
                  <h1>服务与访问</h1>
                  <p>每个服务一个框，框里列出它的所有访问记录；编辑后点底部「保存更改」统一发布。</p>
                </div>
                <span className={`dirty-state${hasChanges || server.dirty ? ' dirty-state--changed' : ''}`}>
                  <span />{hasChanges || server.dirty ? '有未保存修改' : '已保存'}
                </span>
              </div>
              {showSetupGuide ? (
                <SetupGuide
                  serverMode={isServerMode && !target}
                  routeDone={Boolean(target) || server.connected}
                  nasDone={nasConnected}
                  onConfigureRoute={() => setSection('server')}
                  onConnectNas={() => setSection('services')}
                />
              ) : (
                <UnifiedServiceList
                  config={config}
                  onConfigChange={changeConfig}
                  server={server}
                  cfEnabled={Boolean(target)}
                  deployedConfig={savedConfig}
                  deploymentConfig={deploymentConfig}
                  deploymentServiceHostnames={deploymentServiceHostnames}
                  job={job}
                  publishedHealth={publishedHealth}
                  deploying={busy === 'deploy'}
                  checkingHealth={checkingHealth}
                  healthCheckError={healthCheckError}
                  cfZones={cfZones}
                  recheckingHostname={recheckingHostname}
                  onRecheckService={(hostname) => void recheckService(hostname)}
                />
              )}
            </div>
          ) : section === 'services' ? (
            <div className="section-page">
              <div className="page-heading">
                <div>
                  <p className="eyebrow">NAS 连接</p>
                  <h1>NAS 连接信息</h1>
                  <p>用于连接绿联云中的 NAS 服务（两条访问路线共用同一台 NAS）。</p>
                </div>
              </div>
              <NasConnectionPanel
                config={config}
                onChange={changeConfig}
                password={password}
                setPassword={setPassword}
                verifying={verifying}
                verification={verification}
                onVerify={() => void verifyNas()}
              />
            </div>
          ) : section === 'server' ? (
            <RouteManagerPanel
              server={server}
              cfStatus={bootstrap.providers.cloudflare}
              cfConnected={Boolean(target)}
              cfAccountIdSuffix={bootstrap.target?.accountIdSuffix}
              csrfToken={bootstrap.csrfToken}
              onResetCf={() => void resetConnection()}
              resettingCf={resettingConnection}
            />
          ) : section === 'diagnostics' ? (
            <DiagnosticsPage
              csrfToken={bootstrap.csrfToken}
              entries={diagnostics.entries}
              health={publishedHealth}
              healthError={healthCheckError}
              diagnosticsError={diagnosticsError}
              focusedHostname={focusedHostname}
              loading={diagnosticsLoading}
              job={job}
              onClearFocus={() => setFocusedHostname(undefined)}
              onRefresh={refreshDiagnostics}
            />
          ) : section === 'security' ? (
            <SecurityPage
              bootstrap={bootstrap}
              config={config}
              onRestored={() => window.location.reload()}
            />
          ) : null}
        </main>
      </div>

      {section === 'access' && (
        <footer className="action-bar">
          <div className="action-bar__status">
            {visibleValidation.valid && !unifiedIssues.hasErrors ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
            <span>
              <strong>{visibleValidation.valid && !unifiedIssues.hasErrors ? '配置就绪' : '配置需要修正'}</strong>
              <small>点保存后：有改动的记录自动发布到 Cloudflare / 同步到自建服务网关</small>
            </span>
          </div>
          <div className="action-bar__buttons">
            <button
              className="button button--ghost"
              type="button"
              onClick={reset}
              disabled={(!hasChanges && !server.dirty) || saving || Boolean(busy)}
            >↺ 放弃修改</button>
            <button
              className="button button--primary"
              type="button"
              onClick={() => void saveAll()}
              disabled={saving || Boolean(busy) || server.busy === 'push'}
            >
              {saving || busy ? <LoaderCircle className="spin" size={16} /> : null} 💾 保存更改
            </button>
          </div>
        </footer>
      )}

      {showDeploymentOverlay && <DeploymentOverlay job={job} error={deploymentError} onClose={closeDeploymentOverlay} />}

      {notice && (
        <div
          className={`toast toast--${notice.type}`}
          role="status"
        >
          {notice.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
          <span>{notice.message}</span>
          <button type="button" onClick={() => setNotice(undefined)} aria-label="关闭提示"><X size={15} /></button>
        </div>
      )}
    </div>
  );
}
