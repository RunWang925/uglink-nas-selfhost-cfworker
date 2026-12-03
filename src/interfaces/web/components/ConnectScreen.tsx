import {
  ArrowRight,
  ArrowUpRight,
  ArchiveRestore,
  Check,
  Cloud,
  Database,
  HardDrive,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  Route,
  ServerCog,
  ShieldCheck
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { apiPost, ConsoleApiError } from '../lib/api';
import type { BootstrapResponse } from '../../../application/console/contracts';
import { defaultConfig } from '../../../domain/configuration/defaults';
import { Brand } from './Brand';
import { BackupDialog } from './BackupDialog';

interface ConnectScreenProps {
  bootstrap: BootstrapResponse;
}

type Route = 'cloudflare' | 'server';

function errorMessage(error: unknown): string {
  if (error instanceof ConsoleApiError) {
    return error.detail ? `${error.message}（${error.detail}）` : error.message;
  }
  return error instanceof Error ? error.message : '连接失败，请稍后重试。';
}

export function ConnectScreen({ bootstrap }: ConnectScreenProps) {
  const [route, setRoute] = useState<Route>('cloudflare');
  // NAS 账号（第一页一次填完，不做单独验证）
  const [nasId, setNasId] = useState('');
  const [nasUsername, setNasUsername] = useState('');
  const [nasPassword, setNasPassword] = useState('');
  // Cloudflare 凭据
  const [accountId, setAccountId] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [workerName, setWorkerName] = useState('uglink-worker');
  // 自建服务器凭据
  const [serverUrl, setServerUrl] = useState('');
  const [serverToken, setServerToken] = useState('');
  const [freshStartNote, setFreshStartNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [connectionError, setConnectionError] = useState<string>();
  const [restoringBackup, setRestoringBackup] = useState(false);

  const canFillNas = nasId.trim().length > 0
    && nasUsername.trim().length > 0
    && nasPassword.length > 0;
  const canConnectCf = accountId.trim().length === 32
    && apiToken.trim().length >= 20
    && workerName.trim().length > 0;
  const normalizedServerUrl = (() => {
    const raw = serverUrl.trim().replace(/\/+$/u, '');
    if (!raw) return '';
    return /^https?:\/\//u.test(raw) ? raw : `http://${raw}`;
  })();
  const canConnectServer = normalizedServerUrl.length > 0 && serverToken.trim().length > 0;
  const canSubmit = canFillNas && (route === 'cloudflare' ? canConnectCf : canConnectServer);

  const finish = () => {
    window.history.replaceState({}, '', '/');
    window.location.reload();
  };

  // 保存 NAS 凭据到加密会话，供发布时兜底取用（不落浏览器）。
  const saveNasCredentials = async () => {
    await apiPost('/api/nas/credentials', bootstrap.csrfToken, {
      id: nasId.trim(),
      username: nasUsername.trim(),
      password: nasPassword
    });
  };

  const finishCloudflareConnect = async (name: string) => {
    await apiPost<BootstrapResponse>('/api/connections/cloudflare', bootstrap.csrfToken, {
      accountId,
      apiToken,
      workerName: name
    });
    const base = defaultConfig();
    await apiPost('/api/configuration/draft', bootstrap.csrfToken, {
      config: { ...base, uglink: { ...base.uglink, id: nasId.trim(), username: nasUsername.trim() } }
    });
    setApiToken('');
    setNasPassword('');
    finish();
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || busy) return;
    setBusy(true);
    setConnectionError(undefined);
    try {
      await saveNasCredentials();
      if (route === 'cloudflare') {
        // 同名部署：free 直接连；taken 报错；ours 自动换新名全新开始，不弹窗。
        const inspection = await apiPost<{ status: 'free' | 'ours' | 'taken'; suggestedName?: string }>(
          '/api/connections/cloudflare/inspect',
          bootstrap.csrfToken,
          { accountId, apiToken, workerName }
        );
        if (inspection.status === 'taken') {
          setApiToken('');
          setConnectionError(`服务名称“${workerName}”已被其他 Cloudflare 服务使用，请换一个服务名称。`);
          setBusy(false);
          return;
        }
        const name = inspection.status === 'ours' ? (inspection.suggestedName ?? `${workerName}-2`) : workerName;
        if (inspection.status === 'ours') {
          setFreshStartNote(`Cloudflare 上已有「${workerName}」，已自动换用「${name}」全新开始，旧部署保留在 Cloudflare 后台。`);
        }
        await finishCloudflareConnect(name);
        return;
      }

      // 自建：验证网关 → 推送全新配置（绑定账号 + 空服务）→ 切换模式。
      const baseUrl = normalizedServerUrl;
      const adminToken = serverToken.trim();
      await apiPost<unknown>('/api/server-gateway/status', bootstrap.csrfToken, {
        baseUrl,
        adminToken,
        unlockToken: adminToken
      });
      await apiPost<unknown>('/api/server-gateway/push', bootstrap.csrfToken, {
        baseUrl,
        adminToken,
        unlockToken: adminToken,
        config: {
          uglinkId: nasId.trim(),
          username: nasUsername.trim(),
          password: nasPassword,
          services: []
        }
      });
      await apiPost<BootstrapResponse>('/api/connections/mode', bootstrap.csrfToken, {
        accessMode: 'server'
      });
      localStorage.setItem('uglink_server_gateway_connection', JSON.stringify({
        baseUrl,
        adminToken,
        unlockToken: adminToken
      }));
      setServerToken('');
      setNasPassword('');
      finish();
    } catch (error) {
      setApiToken('');
      setServerToken('');
      setConnectionError(errorMessage(error));
      setBusy(false);
    }
  };

  return (
    <div className="connect-shell">
      <header className="connect-header">
        <Brand />
        <div className="connect-header__right">
          <span>安全管理控制台</span>
        </div>
      </header>

      <div className="connect-layout">
        <aside className="connect-rail">
          <div>
            <p className="eyebrow">初始设置</p>
            <h1>一步<br />完成配置</h1>
            <p className="connect-rail__lead">在一个页面填写 NAS 账号与网关凭据，验证通过后即可进入控制台，从空的服务列表开始配置。</p>
          </div>
          <ol className="setup-steps">
            <li className="is-current">
              <span>1</span>
              <div><strong>填写账号与路线</strong><small>NAS 账号与网关凭据</small></div>
            </li>
            <li>
              <span>2</span>
              <div><strong>配置服务映射</strong><small>进入控制台后填写域名与端口</small></div>
            </li>
          </ol>
          <div className="rail-security">
            <ShieldCheck size={19} />
            <p><strong>凭据保护</strong><br />密码与令牌只用服务端会话加密保存，不写入浏览器存储；服务列表从零开始，不带入任何旧记录。</p>
          </div>
        </aside>

        <main className="connect-main">
          <div className="connect-card">
            <div className="connect-card__heading">
              <p className="eyebrow">初始配置</p>
              <h2>一次填完，直接开始</h2>
              <p>填写绿联 NAS 账号并选择网关路线；这里配置好之后进入控制台添加服务即可。</p>
            </div>

            {connectionError && (
              <div className="inline-alert inline-alert--error" role="alert">
                <LockKeyhole size={18} />
                <div><strong>连接没有完成</strong><p>{connectionError}</p></div>
              </div>
            )}

            <form onSubmit={(event) => void submit(event)}>
              <section className="target-picker" aria-labelledby="nas-fields-title">
                <div>
                  <p className="eyebrow">第 1 步</p>
                  <h3 id="nas-fields-title">NAS 账号信息</h3>
                </div>
                <div className="target-picker__fields">
                  <label className="field">
                    <span>UGREENlink ID</span>
                    <input
                      value={nasId}
                      onChange={(event) => setNasId(event.target.value.trim())}
                      placeholder="绿联远程访问 ID"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <small>即 https://ug.link/ 后的设备 ID。</small>
                  </label>
                  <label className="field">
                    <span>登录用户名</span>
                    <input
                      value={nasUsername}
                      onChange={(event) => setNasUsername(event.target.value.trim())}
                      placeholder="绿联账号用户名 / 手机号"
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                  <label className="field field--wide">
                    <span>登录密码</span>
                    <input
                      type="password"
                      value={nasPassword}
                      onChange={(event) => setNasPassword(event.target.value)}
                      placeholder="绿联账号密码"
                      autoComplete="new-password"
                    />
                    <small>保存在服务端加密会话中，发布服务时自动使用，不会写入浏览器。</small>
                  </label>
                </div>
              </section>

              <section className="target-picker" aria-labelledby="route-fields-title">
                <div>
                  <p className="eyebrow">第 2 步</p>
                  <h3 id="route-fields-title">选择网关路线</h3>
                </div>
                <div className="route-picker" role="radiogroup" aria-label="网关路线">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={route === 'cloudflare'}
                    className={`route-card${route === 'cloudflare' ? ' is-active' : ''}`}
                    onClick={() => { setRoute('cloudflare'); setConnectionError(undefined); }}
                  >
                    <span className="route-card__icon route-card__icon--cloud"><Cloud size={22} strokeWidth={1.9} /></span>
                    <span className="route-card__body">
                      <strong>Cloudflare 网关</strong>
                      <small>借助 Cloudflare Worker 提供访问域名。</small>
                    </span>
                    <span className="route-card__check">{route === 'cloudflare' && <Check size={15} />}</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={route === 'server'}
                    className={`route-card${route === 'server' ? ' is-active' : ''}`}
                    onClick={() => { setRoute('server'); setConnectionError(undefined); }}
                  >
                    <span className="route-card__icon route-card__icon--server"><HardDrive size={22} strokeWidth={1.9} /></span>
                    <span className="route-card__body">
                      <strong>自建服务网关</strong>
                      <small>用自己的服务器端口直连，无需域名与 Cloudflare。</small>
                    </span>
                    <span className="route-card__check">{route === 'server' && <Check size={15} />}</span>
                  </button>
                </div>

                {route === 'cloudflare' ? (
                  <div className="target-picker__fields">
                    <label className="field">
                      <span>Account ID</span>
                      <input
                        value={accountId}
                        onChange={(event) => setAccountId(event.target.value.trim().toLowerCase())}
                        placeholder="32 位 Cloudflare Account ID"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={32}
                      />
                      <small>可在 Cloudflare 账户概览中复制。</small>
                    </label>
                    <label className="field">
                      <span>服务名称</span>
                      <input
                        value={workerName}
                        onChange={(event) => setWorkerName(event.target.value.toLowerCase())}
                        placeholder="uglink-worker"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={63}
                      />
                      <small>已有同名部署时会自动换新名称全新创建，不带入旧记录。</small>
                    </label>
                    <label className="field field--wide">
                      <span>API Token</span>
                      <input
                        type="password"
                        value={apiToken}
                        onChange={(event) => setApiToken(event.target.value)}
                        placeholder="粘贴 Cloudflare API Token"
                        autoComplete="new-password"
                        spellCheck={false}
                      />
                      <a
                        className="muted"
                        href="https://dash.cloudflare.com/profile/api-tokens"
                        target="_blank"
                        rel="noreferrer"
                        style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4, marginTop: 6 }}
                      >
                        创建 Token <ArrowUpRight size={13} />
                      </a>
                    </label>
                  </div>
                ) : (
                  <div className="target-picker__fields">
                    <label className="field field--wide">
                      <span>服务器面板地址</span>
                      <input
                        value={serverUrl}
                        onChange={(event) => setServerUrl(event.target.value.trim())}
                        placeholder="例如 123.45.67.89:9090"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <small>一键安装完成后输出的面板地址；不带 http:// 时会自动按 http:// 处理。</small>
                    </label>
                    <label className="field field--wide">
                      <span>访问令牌</span>
                      <input
                        type="password"
                        value={serverToken}
                        onChange={(event) => setServerToken(event.target.value)}
                        placeholder="粘贴服务器网关的访问令牌"
                        autoComplete="new-password"
                        spellCheck={false}
                      />
                      <small>
                        一键安装时打印的令牌；忘记可到服务器执行 install-gateway.sh reset 重置。{' '}
                        <a
                          href="https://github.com/RunWang925/uglink-nas-selfhost-cfworker/blob/main/docs/nas-deployment.md"
                          target="_blank"
                          rel="noreferrer"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                        >
                          部署教程 <ArrowUpRight size={13} />
                        </a>
                      </small>
                    </label>
                  </div>
                )}
              </section>

              {freshStartNote && (
                <div className="inline-alert" role="status">
                  <Check size={18} />
                  <div><strong>已全新开始</strong><p>{freshStartNote}</p></div>
                </div>
              )}

              {route === 'cloudflare' && (
                <section className="resource-review" aria-labelledby="resource-review-title">
                  <div className="resource-review__heading">
                    <div><p className="eyebrow">Token 权限</p><h3 id="resource-review-title">所需权限</h3></div>
                    <span>限定目标账户</span>
                  </div>
                  <ul>
                    <li><ServerCog size={17} /><span><strong>Workers Scripts Write</strong><small>创建和更新 Worker、Secret 与访问域名</small></span><KeyRound size={15} /></li>
                    <li><Database size={17} /><span><strong>Workers KV Storage Write</strong><small>创建并绑定会话缓存命名空间</small></span><KeyRound size={15} /></li>
                    <li><Route size={17} /><span><strong>账户资源范围</strong><small>只包含上面填写的 Cloudflare 账户</small></span><KeyRound size={15} /></li>
                  </ul>
                </section>
              )}

              <div className="security-note">
                <LockKeyhole size={17} />
                <p>凭据经服务端校验后加密保存；服务列表为全新状态，不会带入任何旧记录。</p>
              </div>

              <div className="connect-actions">
                <span>验证通过后将进入控制台添加服务</span>
                <button className="button button--primary" type="submit" disabled={!canSubmit || busy}>
                  {busy ? <LoaderCircle className="spin" size={16} /> : <ArrowRight size={16} />}
                  验证并进入
                </button>
              </div>
            </form>

            <div className="connect-restore">
              <div><strong>已经有控制台备份？</strong><p>使用备份密码恢复连接和服务配置。</p></div>
              <button className="button button--secondary" type="button" onClick={() => setRestoringBackup(true)}>
                <ArchiveRestore size={15} /> 恢复备份
              </button>
            </div>
          </div>
        </main>
      </div>
      <BackupDialog
        csrfToken={bootstrap.csrfToken}
        mode={restoringBackup ? 'restore' : undefined}
        onClose={() => setRestoringBackup(false)}
        onRestored={() => window.location.reload()}
      />
    </div>
  );
}
