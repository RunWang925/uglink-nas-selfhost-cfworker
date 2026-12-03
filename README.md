<h1 align="center">UGLINK NAS Selfhost</h1>

<p align="center"><strong>绿联 NAS 上的服务，不用登录绿联账号，链接发给谁都能直接打开。</strong></p>

<p align="center">用你自己的域名和服务器来转发：CF 部署几乎零成本、延迟稍高；想要低延迟可以自建服务器。基于 <a href="https://github.com/Leonis-Q-F/uglink-worker-nas">Leonis-Q-F/uglink-worker-nas</a> 修改的自托管版本。</p>

<p align="center">
  <a href="https://github.com/RunWang925/uglink-nas-selfhost-cfworker/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/RunWang925/uglink-nas-selfhost-cfworker/check.yml?branch=main&style=flat-square&label=checks" alt="checks"></a>
  <img src="https://img.shields.io/badge/version-v1.3.24-blue?style=flat-square" alt="version">
  <img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers">
  <img src="https://img.shields.io/badge/Docker-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker">
  <img src="https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=nodejs&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/self--hosted-green?style=flat-square" alt="self-hosted">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="license MIT"></a>
</p>

<p align="center">
  <a href="#为什么做这个项目">为什么做</a> ·
  <a href="#功能">功能</a> ·
  <a href="#工作原理">工作原理</a> ·
  <a href="#部署">部署</a> ·
  <a href="#文档">文档</a> ·
  <a href="#安全">安全</a>
</p>

用绿联自带的域名分享，别人点开就能访问，不用注册账号、也不用输入密码；CF 部署几乎不花钱，就是延迟稍微高一点；想要低延迟，可以自己搭一台服务器。

> [!WARNING]
> **请先看这里**
>
> - **绿联跳转模式仅供个人自用或可信的小范围分享**。该模式会借用你自己的绿联账号签发短期访问凭据、经由绿联官方中继转发。项目虽内置了节流与等待重试来降低风险，但**频繁、跨地域（异地）的高频访问仍可能触发绿联的账号风控**，导致账号异常或访问受限。
> - **请勿用于商业用途，或对不特定人群公开分发。**
> - 使用本项目即表示你已了解上述风险，**一切后果由使用者自行承担**；作者与本项目不承担任何责任。

> [!TIP]
> **已实测可用**：绿联 DX4600（UGOS 1.21.1.0016）部署、登录、配置全流程无问题，2026-12-03 验证。其他型号或系统版本的朋友，实测结果欢迎提 Issue 补充，详见 [兼容性测试记录](./docs/nas-deployment.md#9-兼容性测试记录)。

## 为什么做这个项目

绿联 NAS 上的 Docker 应用可以通过官方的 `ug.link` / `ugdocker.link` 域名从外网访问，中继速度本身也不错。但它有一个致命的分享门槛：**链接发给别人后，对方必须登录绿联账号才能打开**——登录流程繁琐，为了临时分享还得给对方单独注册一个绿联账号，非常不方便。换句话说，这条官方链路只适合自己用，不适合分享。

于是想找一套「用自己的域名、别人点开就能直接访问」的方案，找到了 [Leonis-Q-F/uglink-worker-nas](https://github.com/Leonis-Q-F/uglink-worker-nas)。实测下来核心链路稳定、没有明显问题，便在它的基础上做了自托管改造。另外还顺手补上了**自建服务器网关**这条路线——它真正有用的地方，是配合绿联跳转把延迟降下来；至于代理模式，坦白讲属于顺手加的，实际用处不大，有点多此一举。两条路线各有取舍：CF 免服务器、免运维；自建服务器就图个低延迟。

## 功能

- 一个控制台管理 NAS 上多个「服务名 + NAS 端口」的访问入口。
- 两条访问路线任选或都配：Cloudflare Worker（自有域名）／自建服务器网关（有自己的公网 IP 即可，免域名）。
- 每个服务两种模式：**代理**（流量经线路转发，地址始终是你的域名）／**绿联跳转**（跳绿联官方域名验证后走中继，不占你服务器流量）。
- 绿联跳转自动节流与等待重试，降低账号风控风险。
- 控制台设访问密码；服务器网关带版本检测和一键更新。

## 工作原理

访问一个服务要连续做两个选择：**网关部署在哪条线路**，以及**用哪种模式转发**。这两者相互独立——每条线路都支持两种模式。

**两条线路**（网关跑在哪）：

| 线路 | 网关位置 | 访问地址 | 前提 |
| --- | --- | --- | --- |
| Cloudflare Worker | CF 边缘节点 | `https://子域名.你的域名` | CF 账号 + 托管域名 |
| 自建服务器网关 | 你的公网服务器 | `http://服务器IP:端口` | 一台有公网 IP 的服务器；免域名 |

**两种模式**（网关拿到请求后怎么转发）：

| 对比项 | 代理模式 | 绿联跳转 |
| --- | --- | --- |
| 地址栏 | 始终是你的域名 | 变成 `*.ug.link` 绿联域名 |
| 流量路径 | 请求全程经网关转发到 NAS | 网关只签发一次性 ticket 就跳转，之后浏览器直连绿联中继 |
| 网关流量 | 占用（吃服务器带宽 / Worker 请求量） | 几乎不占 |
| 速度体验 | 取决于所走线路；国内低带宽服务器代理反而快且稳 | 直连绿联中继，稳定但多一步跳转 |
| 特点 | 地址不变、体验完整 | 省流量、更安全，但地址栏变化 |

访问流量最终都经过绿联官方通道；本地控制台只负责配置和发布，不承载访问流量。

## 部署

按需选一种路线就行。Cloudflare 日常够用；如果你手上有服务器，也可以顺带部署一套体验一下。

### 1. NAS 上部署控制台（都需要先做这步）

应用中心装 Docker → 创建项目，粘贴下面配置后部署：

```yaml
services:
  console:
    image: ghcr.io/runwang925/uglink-nas-selfhost-cfworker:latest
    container_name: uglink-console
    restart: unless-stopped
    ports:
      - "5173:8787"
    volumes:
      - uglink-data:/data
    # 忘记访问密码时：取消下面 2 行注释并填写新密码（至少 6 位），
    # 用新密码登录成功后重新注释并再次部署。平时保持注释状态。
    # environment:
    #   UGLINK_CONSOLE_PASSWORD: 你的新密码

volumes:
  uglink-data:
```

打开 `http://NAS的IP:5173` 进入控制台。忘记密码时按上面 Compose 里的注释操作即可，完整步骤见 [NAS 部署指南](docs/nas-deployment.md)。

### 2A. 路线一：Cloudflare

首次打开先设访问密码，然后在一个页面里把 **NAS 账号**（UGREENlink ID + 用户名 + 密码）和下面的 **CF 凭据**一起填完，点「验证并进入」即可，网关由控制台自动发布：

- **Account ID**：[CF 后台](https://dash.cloudflare.com) 账户主页右侧「账户详细信息」；
- **API Token**：My Profile → API Tokens → Create Token，加 `Workers Scripts`、`Workers KV Storage` 两条编辑级权限；
- **一个域名**：NS 已托管到 Cloudflare。

每次配置都是全新开始；若同名 Worker 已存在会自动换用新名称部署，不沿用旧记录。访问地址 `https://子域名.你的域名`。

### 2B. 路线二：自建服务器

服务器上一条命令搞定（自动下载源码、构建、启动，**无需预先放任何文件**）。默认从 GitHub 仓库拉取一键脚本：

```bash
curl -fsSL https://raw.githubusercontent.com/RunWang925/uglink-nas-selfhost-cfworker/main/onekey.sh -o /tmp/uglink-onekey.sh && bash /tmp/uglink-onekey.sh
```

国内服务器连不上 GitHub 时，把上面第一条命令换成下面这条（从 jsDelivr CDN 拉取脚本；脚本内部下载源码也会自动在 GitHub 失败后回退 CDN）：

```bash
curl -fsSL https://cdn.jsdelivr.net/gh/RunWang925/uglink-nas-selfhost-cfworker@main/onekey.sh -o /tmp/uglink-onekey.sh && bash /tmp/uglink-onekey.sh
```

脚本会提示管理面板端口（直接回车用默认 `9090`，也可自定义），还会**可选**询问绿联 NAS 密码（直接回车跳过；填写后密码经环境变量注入、不写入配置文件），然后生成随机令牌、启动网关并把令牌打印在屏幕上——**记下这个令牌**，它是进面板的唯一密钥（同时可在面板直接编辑）。放行面板端口和要用的服务端口，用 `http://服务器IP:9090` + 该令牌打开面板。

> [!IMPORTANT]
> **绿联密码在你服务器上是明文存储的（config.json 或 .env），服务器管理员可以看到。请勿在不可信的他人服务器上使用主账号密码——建议用绿联小号，或部署在自己的服务器上。** 多台 NAS 请各部署一个网关，不要共用（配置会互相覆盖）。

重复执行同一条命令属于**覆盖重装**：脚本会检测到已有安装，保留原令牌和端口、只更新程序并重建容器，不会把你锁在外面；想换令牌用下面的 reset 命令。

后续管理命令（脚本会自动找到默认安装目录 `/opt/uglink`，从任意目录执行都可以；装在别处时加 `UGLINK_DIR=/你的目录` 前缀。GitHub 源；国内服务器同样把 `raw.githubusercontent.com/.../main` 换成 `cdn.jsdelivr.net/gh/...@main` 即可）。

**忘记令牌 → 重置**（旧令牌立即失效）：

```bash
curl -fsSL https://raw.githubusercontent.com/RunWang925/uglink-nas-selfhost-cfworker/main/deploy/install-gateway.sh -o /tmp/uglink-install.sh && bash /tmp/uglink-install.sh reset
```

**卸载**（彻底删除容器、镜像、令牌和数据，不可恢复）：

```bash
curl -fsSL https://raw.githubusercontent.com/RunWang925/uglink-nas-selfhost-cfworker/main/deploy/uninstall-gateway.sh -o /tmp/uglink-uninstall.sh && bash /tmp/uglink-uninstall.sh
```

接着在控制台「线路管理」填服务器地址和刚刚的令牌，添加服务填「服务名 + NAS 端口 + 服务器端口」，保存即可。

## 文档

- [NAS 部署指南](docs/nas-deployment.md)：部署、配置、升级、常见问题，一篇就够了
- [安全策略](.github/SECURITY.md)：凭据处理、暴露边界

## 安全

控制台默认供可信局域网使用，公网访问请自行加 HTTPS 和身份验证。映射到公网的服务请保留自身认证，敏感服务建议套 Cloudflare Access。

## 致谢与许可证

基于 [Leonis-Q-F/uglink-worker-nas](https://github.com/Leonis-Q-F/uglink-worker-nas) 修改，感谢原作者与 [linux.do](https://linux.do/) 社区。许可证 [MIT](LICENSE)。
