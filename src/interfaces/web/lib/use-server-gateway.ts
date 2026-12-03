import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, apiPost, ConsoleApiError } from './api';

export interface ServerMapping {
  name: string;
  nasPort: string;
  serverPort: string;
  accessMode: 'proxy' | 'ticket';
}

export interface ServerConnection {
  baseUrl: string;
  adminToken: string;
  unlockToken: string;
}

export interface ServerConfigResponse {
  configured: boolean;
  version?: string;
  uglinkId?: string;
  username?: string;
  trafficMonthlyThresholdGb?: number | null;
  services?: Array<{ name: string; nasPort: string | number; serverPort: string | number; accessMode?: string }>;
}

export interface ServerStatusResponse {
  version?: string;
  traffic: {
    monthlyTotals: { rx: number; tx: number };
    allTime: { rx: number; tx: number };
    period: string;
    monthlyServices: Array<{ service: string; rx: number; tx: number }>;
    thresholdExceeded: boolean;
    thresholdBytes?: number;
  };
  services?: Array<{ name: string; listening: boolean }>;
}

export interface ServerUpdateStatus {
  version?: string;
  pending?: boolean;
  lastUpdate?: { status: string; from: string; to: string; at: string; message: string } | null;
}

export type ServerUpdatePhase = 'idle' | 'running' | 'ok' | 'failed';

const CONNECTION_KEY = 'uglink_server_gateway_connection';

function loadConnection(): ServerConnection {
  try {
    const raw = localStorage.getItem(CONNECTION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ServerConnection>;
      return { baseUrl: parsed.baseUrl ?? '', adminToken: parsed.adminToken ?? '', unlockToken: parsed.unlockToken ?? '' };
    }
  } catch {
    // Ignore malformed stored data.
  }
  return { baseUrl: '', adminToken: '', unlockToken: '' };
}

function normalizeMappings(rows: ServerMapping[]): string {
  return JSON.stringify(rows
    .filter((row) => row.name.trim() && row.nasPort.trim() && row.serverPort.trim())
    .map((row) => ({ ...row, name: row.name.trim(), nasPort: row.nasPort.trim(), serverPort: row.serverPort.trim() })));
}

export function messageOf(error: unknown): string {
  if (error instanceof ConsoleApiError) return error.detail ? `${error.message}（${error.detail}）` : error.message;
  return error instanceof Error ? error.message : '发生了未知错误。';
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(2)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function useServerGateway(csrfToken: string) {
  const [connection, setConnection] = useState<ServerConnection>(loadConnection);
  const [mappings, setMappings] = useState<ServerMapping[]>([]);
  const [remote, setRemote] = useState<ServerConfigResponse>();
  const [status, setStatus] = useState<ServerStatusResponse>();
  const [busy, setBusy] = useState<'pull' | 'push' | 'status'>();
  const [message, setMessage] = useState<{ kind: 'ok' | 'bad'; text: string }>();
  const [pulled, setPulled] = useState(false);
  const [latestVersion, setLatestVersion] = useState<string>();
  const [updatePhase, setUpdatePhase] = useState<ServerUpdatePhase>('idle');
  const [updateMessage, setUpdateMessage] = useState<string>();
  const baseline = useRef<string>(normalizeMappings([]));
  const baselineRows = useRef<ServerMapping[]>([]);
  const autoPull = useRef(false);
  const updatePolling = useRef(false);

  const persistConnection = useCallback((next: ServerConnection) => {
    const connectionChanged = next.baseUrl !== connection.baseUrl || next.adminToken !== connection.adminToken;
    setConnection(next);
    localStorage.setItem(CONNECTION_KEY, JSON.stringify(next));
    // Editing the address/token invalidates any data pulled from the previous
    // gateway. Clear it so version blocks and service statuses never show stale
    // data until a fresh connection succeeds.
    if (connectionChanged) {
      setRemote(undefined);
      setStatus(undefined);
      setPulled(false);
      autoPull.current = false;
    }
  }, [connection.baseUrl, connection.adminToken]);

  const call = useCallback(async (action: 'pull' | 'push' | 'status', config?: Record<string, unknown>) => {
    return apiPost<ServerConfigResponse & ServerStatusResponse>(
      `/api/server-gateway/${action}`,
      csrfToken,
      {
        baseUrl: connection.baseUrl,
        adminToken: connection.adminToken,
        // 单令牌方案：编辑令牌未单独设置时与访问令牌同值。
        unlockToken: connection.unlockToken || connection.adminToken,
        ...(config ? { config } : {})
      }
    );
  }, [connection, csrfToken]);

  const refreshStatus = useCallback(async () => {
    if (!connection.baseUrl || !connection.adminToken) return;
    setBusy('status');
    try {
      const data = await call('status');
      setStatus({ version: data.version, traffic: data.traffic, services: data.services });
    } catch (error) {
      setMessage({ kind: 'bad', text: `获取状态失败：${messageOf(error)}` });
    } finally {
      setBusy(undefined);
    }
  }, [call, connection]);

  const applyRemote = useCallback((data: ServerConfigResponse) => {
    setRemote(data);
    const rows = (data.services ?? []).map((entry) => ({
      name: String(entry.name ?? ''),
      nasPort: String(entry.nasPort ?? ''),
      serverPort: String(entry.serverPort ?? ''),
      accessMode: entry.accessMode === 'ticket' ? 'ticket' as const : 'proxy' as const
    }));
    setMappings(rows);
    baseline.current = normalizeMappings(rows);
    baselineRows.current = rows;
  }, []);

  const pull = useCallback(async (silent = false) => {
    setBusy('pull');
    if (!silent) setMessage(undefined);
    try {
      const data = await call('pull');
      applyRemote(data);
      setPulled(true);
      if (!silent) setMessage({ kind: 'ok', text: '已拉取服务器当前配置，可直接修改后同步回去。' });
    } catch (error) {
      if (!silent) setMessage({ kind: 'bad', text: `拉取失败：${messageOf(error)}` });
    } finally {
      setBusy(undefined);
    }
  }, [applyRemote, call]);

  const push = useCallback(async (): Promise<boolean> => {
    setBusy('push');
    setMessage(undefined);
    const config = {
      services: mappings.filter((entry) => entry.name.trim() && entry.nasPort.trim() && entry.serverPort.trim())
    };
    try {
      const data = await call('push', config);
      applyRemote(data);
      setStatus((previous) => previous ? { ...previous, traffic: data.traffic } : previous);
      setMessage({ kind: 'ok', text: '已同步到服务器网关，配置即时生效。' });
      return true;
    } catch (error) {
      setMessage({ kind: 'bad', text: `同步失败：${messageOf(error)}` });
      return false;
    } finally {
      setBusy(undefined);
    }
  }, [applyRemote, call, mappings]);

  const resetMappings = useCallback(() => {
    setMappings(baselineRows.current);
    setMessage(undefined);
  }, []);

  // 断开连接：只清除本浏览器保存的地址与令牌，服务器网关上的配置与数据不受影响。
  const disconnect = useCallback(() => {
    localStorage.removeItem(CONNECTION_KEY);
    setConnection({ baseUrl: '', adminToken: '', unlockToken: '' });
    setRemote(undefined);
    setStatus(undefined);
    setMappings([]);
    setPulled(false);
    setMessage({ kind: 'ok', text: '已断开本机与服务器网关的连接（服务器上的配置和数据未删除，可随时重新连接）。' });
  }, []);

  // Repo VERSION (three-way comparison: console vs server vs repo).
  const fetchLatestVersion = useCallback(async (silent = false) => {
    try {
      const data = await apiGet<{ latest: string | null }>('/api/server-gateway/latest-version');
      setLatestVersion(data?.latest ?? undefined);
      if (!silent && !data?.latest) setMessage({ kind: 'bad', text: '获取仓库最新版本失败（可能无法访问 GitHub），已只按本地版本对比。' });
    } catch {
      setLatestVersion(undefined);
      if (!silent) setMessage({ kind: 'bad', text: '获取仓库最新版本失败，已只按本地版本对比。' });
    }
  }, []);

  // One-click server gateway update: trigger, then poll until the host-side
  // updater reports success/failure. The gateway container restarts during the
  // update, so individual polls may fail and must be retried.
  const triggerUpdate = useCallback(async () => {
    if (updatePolling.current) return;
    updatePolling.current = true;
    setUpdatePhase('running');
    setUpdateMessage('更新请求已发送，服务器正在拉取代码并重建（约 2–5 分钟）…');
    const before = status?.version;
    try {
      await apiPost('/api/server-gateway/update', csrfToken, {
        baseUrl: connection.baseUrl,
        adminToken: connection.adminToken
      });
    } catch (error) {
      updatePolling.current = false;
      setUpdatePhase('failed');
      setUpdateMessage(`触发更新失败：${messageOf(error)}。可到服务器控制台（IP:9090 → 版本与更新）重试，或 SSH 执行 bash /opt/uglink/server-update.sh manual。`);
      return;
    }
    for (let attempt = 0; attempt < 66; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      try {
        const data = await apiPost<ServerUpdateStatus>('/api/server-gateway/update-status', csrfToken, {
          baseUrl: connection.baseUrl,
          adminToken: connection.adminToken
        });
        if (!data.pending) {
          const rec = data.lastUpdate;
          updatePolling.current = false;
          if (rec && rec.status === 'failed') {
            setUpdatePhase('failed');
            setUpdateMessage(`更新失败：${rec.message || '详见服务器 /opt/uglink/update.log'}。可 SSH 执行 bash /opt/uglink/server-update.sh manual 或按升级说明回滚。`);
          } else if (rec && rec.to) {
            setUpdatePhase('ok');
            setUpdateMessage(`更新完成：${rec.from} → ${rec.to}。`);
            await refreshStatus();
            await fetchLatestVersion(true);
          } else {
            setUpdatePhase('ok');
            setUpdateMessage('更新完成。');
            await refreshStatus();
            await fetchLatestVersion(true);
          }
          return;
        }
      } catch {
        // Gateway restarting during the update — keep polling.
      }
      if (attempt === 65) {
        updatePolling.current = false;
        setUpdatePhase('failed');
        setUpdateMessage('更新超时（约 5 分钟仍未完成）：请到服务器查看 /opt/uglink/update.log，或 SSH 执行 bash /opt/uglink/server-update.sh manual。');
      }
    }
    void before;
  }, [connection, csrfToken, status?.version, refreshStatus, fetchLatestVersion]);

  const connected = Boolean(connection.baseUrl && connection.adminToken);

  // Pull the server's live mappings once on mount so the unified service list
  // reflects what is actually deployed, and keep the status fresh.
  useEffect(() => {
    if (!connected) return undefined;
    if (!autoPull.current) {
      autoPull.current = true;
      void pull(true);
    }
    void fetchLatestVersion(true);
    return undefined;
  }, [connected, pull, fetchLatestVersion]);

  useEffect(() => {
    if (!connected) return undefined;
    void refreshStatus();
    const timer = window.setInterval(() => void refreshStatus(), 15_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection.baseUrl, connection.adminToken]);

  const dirty = normalizeMappings(mappings) !== baseline.current;

  const listeningByName = new Map((status?.services ?? []).map((entry) => [entry.name, entry.listening]));

  return {
    connection,
    persistConnection,
    mappings,
    setMappings,
    remote,
    status,
    busy,
    message,
    setMessage,
    pulled,
    connected,
    dirty,
    listeningByName,
    latestVersion,
    updatePhase,
    updateMessage,
    triggerUpdate,
    fetchLatestVersion,
    pull,
    push,
    resetMappings,
    disconnect,
    refreshStatus
  };
}

export type ServerGatewayState = ReturnType<typeof useServerGateway>;
