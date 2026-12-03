import type { CloudflareConnection } from '../../application/console/contracts';
import { ApplicationError } from '../../application/common/application-error';
import type {
  CloudflareConnectionProvider,
  CloudflareDeploymentProvider,
  CloudflareDeploymentStatus,
  KvNamespaceReference
} from '../../application/console/ports';
import type { UglinkConfig } from '../../domain/configuration/model';
import { resolveUglinkConfig } from '../../domain/configuration/validation';
import type { WorkerTarget } from '../../domain/deployment/model';
import {
  CONTROL_MANAGED_BINDING,
  CONTROL_MANAGED_MARKER,
  createWorkerRuntimeBindings
} from './worker-configuration';
import {
  TARGET_COMPATIBILITY_DATE,
  TARGET_WORKER_MODULE,
  TARGET_WORKER_SOURCE
} from './target-worker';

const API_ROOT = 'https://api.cloudflare.com/client/v4';
const CONTROL_CONFIGURATION_KEY = 'uglink-control:configuration:v2';

interface CloudflareMessage {
  code?: number;
  message?: string;
}

interface CloudflareEnvelope<T> {
  success: boolean;
  result: T;
  errors?: CloudflareMessage[];
  messages?: CloudflareMessage[];
  result_info?: {
    page?: number;
    total_pages?: number;
    count?: number;
    total_count?: number;
  };
}

interface CloudflareAccount {
  id: string;
  name: string;
}

type CloudflareKvNamespace = KvNamespaceReference;

interface CloudflareSecret {
  name: string;
  type: string;
}

interface CloudflareWorkerSettings {
  bindings?: Array<{
    name?: string;
    type?: string;
    text?: string;
    namespace_id?: string;
  }>;
}

interface CloudflareZone {
  id: string;
  name: string;
  status: string;
}

interface CloudflareDomain {
  id: string;
  hostname: string;
  service: string;
  zone_id: string;
  zone_name: string;
}

interface CloudflareDeployments {
  deployments: Array<{
    id: string;
    created_on: string;
    source: string;
    annotations?: {
      'workers/message'?: string;
    };
  }>;
}

interface CloudflareUploadResult {
  id?: string;
  deployment_id?: string;
  etag?: string;
  startup_time_ms?: number;
}

function apiStatus(status: number): number {
  if (status === 401) return 401;
  if (status === 403) return 403;
  if (status === 409) return 409;
  return 502;
}

function cloudflareApiError<T>(status: number, body?: CloudflareEnvelope<T>): ApplicationError {
  const detail = body?.errors
    ?.map((error) => [error.code, error.message].filter(Boolean).join(': '))
    .filter(Boolean)
    .join('；');
  const code = status === 401
    ? 'cloudflare_token_invalid'
    : status === 403
      ? 'cloudflare_permission_denied'
      : 'cloudflare_api_failed';
  const message = status === 401
    ? 'Cloudflare API Token 无效、已过期或已被撤销。'
    : status === 403
      ? 'Cloudflare API Token 无权完成该操作。'
      : 'Cloudflare 暂时无法完成请求。';
  return new ApplicationError(apiStatus(status), code, message, detail || `HTTP ${status}`);
}

async function cloudflareFetch(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  headers.set('Authorization', `Bearer ${token}`);
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(`${API_ROOT}${path}`, { ...init, headers });
}

async function cloudflareEnvelope<T>(
  path: string,
  token: string,
  init: RequestInit = {},
  allowNotFound = false
): Promise<CloudflareEnvelope<T> | undefined> {
  const response = await cloudflareFetch(path, token, init);
  if (allowNotFound && response.status === 404) {
    await response.body?.cancel();
    return undefined;
  }

  const text = await response.text();
  let body: CloudflareEnvelope<T> | undefined;
  if (text) {
    try {
      body = JSON.parse(text) as CloudflareEnvelope<T>;
    } catch {
      body = undefined;
    }
  }
  if (!response.ok || (body && !body.success)) {
    throw cloudflareApiError(response.status, body);
  }
  if (!body) {
    return { success: true, result: undefined as T };
  }
  return body;
}

async function cloudflareValue(
  path: string,
  token: string,
  allowNotFound = false
): Promise<string | undefined> {
  const response = await cloudflareFetch(path, token);
  if (allowNotFound && response.status === 404) {
    await response.body?.cancel();
    return undefined;
  }
  const text = await response.text();
  if (!response.ok) {
    let body: CloudflareEnvelope<unknown> | undefined;
    try {
      body = JSON.parse(text) as CloudflareEnvelope<unknown>;
    } catch {
      body = undefined;
    }
    throw cloudflareApiError(response.status, body);
  }
  return text;
}

async function cloudflareRequest<T>(
  path: string,
  token: string,
  init: RequestInit = {}
): Promise<T> {
  const body = await cloudflareEnvelope<T>(path, token, init);
  return body!.result;
}

export async function createCloudflareConnection(
  accountId: string,
  apiToken: string
): Promise<CloudflareConnection> {
  const encodedAccountId = encodeURIComponent(accountId);
  const account = await cloudflareRequest<CloudflareAccount>(
    `/accounts/${encodedAccountId}`,
    apiToken
  );
  if (
    typeof account.id !== 'string'
    || account.id.toLowerCase() !== accountId
    || typeof account.name !== 'string'
    || account.name.trim().length === 0
  ) {
    throw new ApplicationError(502, 'cloudflare_account_invalid', 'Cloudflare 返回的账户信息无效。');
  }

  try {
    await Promise.all([
      cloudflareRequest<CloudflareDomain[]>(
        `/accounts/${encodedAccountId}/workers/domains`,
        apiToken
      ),
      cloudflareRequest<CloudflareKvNamespace[]>(
        `/accounts/${encodedAccountId}/storage/kv/namespaces?order=title&direction=asc&per_page=5`,
        apiToken
      )
    ]);
  } catch (error) {
    if (error instanceof ApplicationError && error.status === 403) {
      throw new ApplicationError(
        403,
        'cloudflare_permissions_missing',
        'API Token 缺少管理 Worker 或 Workers KV 的权限。',
        '请授予 Workers Scripts Write 和 Workers KV Storage Write，并把资源范围限定到该账户。'
      );
    }
    throw error;
  }

  return {
    apiToken,
    account: { id: account.id.toLowerCase(), name: account.name.trim() },
    connectedAt: Date.now()
  };
}

/**
 * 连接时校验同名 Worker 归属：保留"同名 Worker 冲突保护"，
 * 但不再读取云端已部署配置（完全不复用：发布一律以控制台当前配置覆盖）。
 */
async function managedWorkerStatus(
  accountId: string,
  apiToken: string,
  workerName: string
): Promise<'free' | 'ours' | 'taken'> {
  const settings = await cloudflareEnvelope<CloudflareWorkerSettings>(
    `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}/settings`,
    apiToken,
    {},
    true
  );
  if (!settings) return 'free';
  const bindings = settings.result.bindings || [];
  const managed = bindings.some((binding) => (
    binding.name === CONTROL_MANAGED_BINDING
    && binding.type === 'plain_text'
    && binding.text === CONTROL_MANAGED_MARKER
  ));
  return managed ? 'ours' : 'taken';
}

function randomHex(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * 连接前的同名部署探测：free=名称可用；ours=本项目旧部署（供前端弹窗
 * 询问"全新开始 / 继续使用"）；taken=同名但非本项目（连接阶段直接拒绝）。
 * ours 时顺带探测一个未占用的后备名称，前端"全新开始"直接使用。
 */
export async function inspectWorkerName(
  accountId: string,
  apiToken: string,
  workerName: string
): Promise<{ status: 'free' | 'ours' | 'taken'; suggestedName?: string }> {
  const status = await managedWorkerStatus(accountId, apiToken, workerName);
  if (status !== 'ours') return { status };

  // 后备名称：-2、-3……逐个探测；全部被占时退回随机后缀（Worker 名称只允许
  // 小写字母、数字与连字符，随机部分必须用十六进制）。
  const base = workerName.slice(0, 54);
  for (let suffix = 2; suffix <= 21; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (await managedWorkerStatus(accountId, apiToken, candidate) === 'free') {
      return { status, suggestedName: candidate };
    }
  }
  return { status, suggestedName: `${base}-${randomHex(4)}` };
}

export async function verifyWorkerOwnership(
  accountId: string,
  apiToken: string,
  workerName: string
): Promise<void> {
  const status = await managedWorkerStatus(accountId, apiToken, workerName);
  if (status !== 'taken') return;
  throw new ApplicationError(
    409,
    'cloudflare_worker_name_conflict',
    `服务名称“${workerName}”已被其他 Cloudflare 服务使用。`,
    '请选择新的服务名称；系统不会读取或覆盖现有服务。'
  );
}

export async function loadCloudflareConfiguration(
  accountId: string,
  apiToken: string,
  workerName: string
): Promise<UglinkConfig | undefined> {
  const settings = await cloudflareEnvelope<CloudflareWorkerSettings>(
    `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}/settings`,
    apiToken,
    {},
    true
  );
  if (!settings) return undefined;

  const bindings = settings.result.bindings || [];
  const managed = bindings.some((binding) => (
    binding.name === CONTROL_MANAGED_BINDING
    && binding.type === 'plain_text'
    && binding.text === CONTROL_MANAGED_MARKER
  ));
  if (!managed) {
    throw new ApplicationError(
      409,
      'cloudflare_worker_name_conflict',
      `服务名称“${workerName}”已被其他 Cloudflare 服务使用。`,
      '请选择新的服务名称；系统不会读取或覆盖现有服务。'
    );
  }

  const namespaceId = bindings.find((binding) => (
    binding.name === 'UGLINK_CACHE' && binding.type === 'kv_namespace'
  ))?.namespace_id;
  if (!namespaceId) {
    throw new ApplicationError(502, 'cloudflare_configuration_invalid', 'Cloudflare 服务缺少配置存储绑定。');
  }

  const stored = await cloudflareValue(
    `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}`
      + `/values/${encodeURIComponent(CONTROL_CONFIGURATION_KEY)}`,
    apiToken,
    true
  );
  if (!stored) return undefined;
  try {
    return resolveUglinkConfig(JSON.parse(stored) as unknown);
  } catch {
    throw new ApplicationError(502, 'cloudflare_configuration_invalid', 'Cloudflare 服务配置无效。');
  }
}

export async function hasWorkerPassword(
  apiToken: string,
  target: WorkerTarget
): Promise<boolean> {
  const envelope = await cloudflareEnvelope<CloudflareSecret[]>(
    `/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(target.workerName)}/secrets`,
    apiToken,
    {},
    true
  );
  return envelope?.result.some((secret) => secret.name === 'PASSWORD') === true;
}

export async function assertWorkerOwnership(
  apiToken: string,
  target: WorkerTarget
): Promise<void> {
  const envelope = await cloudflareEnvelope<CloudflareWorkerSettings>(
    `/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(target.workerName)}/settings`,
    apiToken,
    {},
    true
  );
  if (!envelope) return;

  const bindings = envelope.result.bindings || [];
  const managed = bindings.some((binding) => (
    binding.name === CONTROL_MANAGED_BINDING
    && binding.type === 'plain_text'
    && binding.text === CONTROL_MANAGED_MARKER
  ));
  if (managed) return;

  throw new ApplicationError(
    409,
    'cloudflare_worker_name_conflict',
    `服务名称“${target.workerName}”已被其他 Cloudflare 服务使用。`,
    '请选择新的服务名称；系统不会覆盖现有服务。'
  );
}

export async function saveCloudflareConfiguration(
  apiToken: string,
  target: WorkerTarget,
  config: UglinkConfig,
  namespace: KvNamespaceReference
): Promise<void> {
  await cloudflareRequest(
    `/accounts/${encodeURIComponent(target.accountId)}/storage/kv/namespaces/${encodeURIComponent(namespace.id)}`
      + `/values/${encodeURIComponent(CONTROL_CONFIGURATION_KEY)}`,
    apiToken,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config)
    }
  );
}

export async function ensureKvNamespace(
  apiToken: string,
  target: WorkerTarget
): Promise<CloudflareKvNamespace> {
  const title = `${target.workerName}-uglink-cache`;
  const namespaces = await cloudflareRequest<CloudflareKvNamespace[]>(
    `/accounts/${encodeURIComponent(target.accountId)}/storage/kv/namespaces?order=title&direction=asc&per_page=1000`,
    apiToken
  );
  const existing = namespaces.find((namespace) => namespace.title === title);
  if (existing) return existing;
  return cloudflareRequest<CloudflareKvNamespace>(
    `/accounts/${encodeURIComponent(target.accountId)}/storage/kv/namespaces`,
    apiToken,
    { method: 'POST', body: JSON.stringify({ title }) }
  );
}

export async function uploadProxyWorker(
  apiToken: string,
  target: WorkerTarget,
  config: UglinkConfig,
  namespace: CloudflareKvNamespace
): Promise<CloudflareUploadResult> {
  const runtimeBindings = await createWorkerRuntimeBindings(config);
  const metadata = {
    main_module: TARGET_WORKER_MODULE,
    bindings: [
      { name: 'UGLINK_CACHE', type: 'kv_namespace', namespace_id: namespace.id },
      ...Object.entries(runtimeBindings).map(([name, text]) => ({ name, type: 'plain_text', text })),
      { name: CONTROL_MANAGED_BINDING, type: 'plain_text', text: CONTROL_MANAGED_MARKER }
    ],
    compatibility_date: TARGET_COMPATIBILITY_DATE,
    compatibility_flags: ['nodejs_compat'],
    keep_bindings: ['secret_text', 'secret_key'],
    placement: { mode: 'smart' },
    observability: { enabled: true, head_sampling_rate: 1 }
  };
  const form = new FormData();
  form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.set(
    TARGET_WORKER_MODULE,
    new Blob([TARGET_WORKER_SOURCE], { type: 'application/javascript+module' }),
    TARGET_WORKER_MODULE
  );
  return cloudflareRequest<CloudflareUploadResult>(
    `/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(target.workerName)}`,
    apiToken,
    { method: 'PUT', body: form }
  );
}

export async function updateWorkerPassword(
  apiToken: string,
  target: WorkerTarget,
  password: string
): Promise<void> {
  if (password.length < 1 || password.length > 4096) {
    throw new ApplicationError(400, 'invalid_password', 'NAS 密码长度无效。');
  }
  await cloudflareRequest(
    `/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(target.workerName)}/secrets`,
    apiToken,
    {
      method: 'PUT',
      body: JSON.stringify({ name: 'PASSWORD', text: password, type: 'secret_text' })
    }
  );
}

/**
 * Fail fast when a desired hostname does not belong to any zone on the target
 * account. Workers custom domains cannot be attached to such hostnames (the
 * API fails with 10082), and catching this before the upload keeps the live
 * worker untouched instead of half-published.
 */
/** List the domain zones this token can see, for the domain-picker in the UI. */
export async function listAccountZones(
  apiToken: string,
  accountId: string
): Promise<Array<{ id: string; name: string; status: string }>> {
  const zones = await cloudflareRequest<CloudflareZone[]>(
    `/zones?account.id=${encodeURIComponent(accountId)}&per_page=50`,
    apiToken
  );
  return zones
    .filter((zone) => typeof zone.name === 'string' && zone.name.trim().length > 0)
    .map((zone) => ({ id: zone.id, name: zone.name.toLowerCase(), status: zone.status }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export async function assertHostnamesInAccountZones(
  apiToken: string,
  target: WorkerTarget,
  desiredHostnames: string[]
): Promise<void> {
  if (desiredHostnames.length === 0) return;
  const zones = await cloudflareRequest<CloudflareZone[]>(
    `/zones?account.id=${encodeURIComponent(target.accountId)}&per_page=50`,
    apiToken
  );
  const zoneNames = zones.map((zone) => zone.name.toLowerCase());
  const invalid = desiredHostnames.filter((hostname) => {
    const host = hostname.toLowerCase();
    return !zoneNames.some((zone) => host === zone || host.endsWith(`.${zone}`));
  });
  if (invalid.length > 0) {
    throw new ApplicationError(
      400,
      'cloudflare_zone_mismatch',
      `${invalid.join('、')} 不属于你 Cloudflare 账号内的任何域名区域，发布已取消，现有配置未受影响。`,
      `常见原因：域名拼写错误，或该域名尚未添加到 Cloudflare。账号内现有区域：${zoneNames.join('、') || '（无）'}`
    );
  }
}

export async function reconcileWorkerDomains(
  apiToken: string,
  target: WorkerTarget,
  desiredHostnames: string[]
): Promise<void> {
  const domains = await cloudflareRequest<CloudflareDomain[]>(
    `/accounts/${encodeURIComponent(target.accountId)}/workers/domains`,
    apiToken
  );
  const desired = new Set(desiredHostnames.map((hostname) => hostname.toLowerCase()));
  const conflict = domains.find((domain) => (
    desired.has(domain.hostname.toLowerCase()) && domain.service !== target.workerName
  ));
  if (conflict) {
    throw new ApplicationError(
      409,
      'cloudflare_domain_conflict',
      `${conflict.hostname} 已绑定到另一个服务。`,
      `当前目标：${conflict.service}`
    );
  }

  const current = domains.filter((domain) => domain.service === target.workerName);
  const currentHosts = new Set(current.map((domain) => domain.hostname.toLowerCase()));
  for (const hostname of desired) {
    if (currentHosts.has(hostname)) continue;
    await cloudflareRequest(
      `/accounts/${encodeURIComponent(target.accountId)}/workers/domains`,
      apiToken,
      { method: 'PUT', body: JSON.stringify({ hostname, service: target.workerName }) }
    );
  }

  for (const domain of current) {
    if (desired.has(domain.hostname.toLowerCase())) continue;
    await cloudflareRequest(
      `/accounts/${encodeURIComponent(target.accountId)}/workers/domains/${encodeURIComponent(domain.id)}`,
      apiToken,
      { method: 'DELETE' }
    );
  }
}

export async function updateWorkerSubdomain(
  apiToken: string,
  target: WorkerTarget,
  workersDev: boolean,
  previewUrls: boolean
): Promise<void> {
  await cloudflareRequest(
    `/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(target.workerName)}/subdomain`,
    apiToken,
    {
      method: 'POST',
      headers: { 'Cloudflare-Workers-Script-Api-Date': '2025-08-01' },
      body: JSON.stringify({ enabled: workersDev, previews_enabled: previewUrls })
    }
  );
}

export async function getLatestCloudflareDeployment(
  apiToken: string,
  target: WorkerTarget
): Promise<CloudflareDeploymentStatus | undefined> {
  const result = await cloudflareRequest<CloudflareDeployments>(
    `/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(target.workerName)}/deployments`,
    apiToken
  );
  const deployment = result.deployments[0];
  if (!deployment) return undefined;
  return {
    id: deployment.id,
    createdAt: deployment.created_on,
    source: deployment.source,
    ...(deployment.annotations?.['workers/message']
      ? { message: deployment.annotations['workers/message'] }
      : {})
  };
}

export function cloudflareDashboardUrl(target: WorkerTarget): string {
  return `https://dash.cloudflare.com/${target.accountId}/workers/services/view/${encodeURIComponent(target.workerName)}/production`;
}

export const cloudflareConnectionProvider: CloudflareConnectionProvider = {
  connect: createCloudflareConnection,
  verifyWorkerOwnership,
  inspectWorker: inspectWorkerName,
  listZones: (accountId, apiToken) => listAccountZones(apiToken, accountId)
};

export function createCloudflareDeploymentProvider(apiToken: string): CloudflareDeploymentProvider {
  return {
    assertWorkerOwnership: (target) => assertWorkerOwnership(apiToken, target),
    hasWorkerPassword: (target) => hasWorkerPassword(apiToken, target),
    ensureKvNamespace: (target) => ensureKvNamespace(apiToken, target),
    saveConfiguration: (target, config, namespace) => (
      saveCloudflareConfiguration(apiToken, target, config, namespace)
    ),
    async uploadWorker(target, config, namespace) {
      const result = await uploadProxyWorker(apiToken, target, config, namespace);
      return { ...(result.deployment_id ? { deploymentId: result.deployment_id } : {}) };
    },
    updatePassword: (target, password) => updateWorkerPassword(apiToken, target, password),
    reconcileDomains: (target, hostnames) => reconcileWorkerDomains(apiToken, target, hostnames),
    assertDomainsZoned: (target, hostnames) => assertHostnamesInAccountZones(apiToken, target, hostnames),
    updateSubdomain: (target, workersDev, previewUrls) => (
      updateWorkerSubdomain(apiToken, target, workersDev, previewUrls)
    ),
    latestDeployment: (target) => getLatestCloudflareDeployment(apiToken, target),
    dashboardUrl: cloudflareDashboardUrl
  };
}
