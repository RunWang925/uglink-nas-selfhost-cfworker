#!/usr/bin/env node
// 生成 .generated/gateway/worker.js —— 供 src/infrastructure/cloudflare/target-worker.ts 以 ?raw 方式内联。
//
// 为什么需要这个包装脚本：
// wrangler 把项目根目录认定为「配置文件所在目录」，因此 --outdir 传相对路径时会被解析到 config/ 下
// （产物落到 config/.generated/gateway/），而源码里的 ?raw 导入指向仓库根目录的 .generated/gateway/。
// 这里显式计算并传入绝对路径，保证无论从哪个目录调用，产物位置都固定且与导入路径一致。

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
// wrangler 的 package.json 未导出 bin 子路径，直接用其 CLI 入口（等价于 bin/wrangler.js）
const wranglerCli = require.resolve('wrangler');
const outdir = path.join(repoRoot, '.generated', 'gateway');

const result = spawnSync(
  process.execPath,
  [
    wranglerCli,
    'deploy',
    '--config',
    'config/wrangler.gateway.bundle.jsonc',
    '--dry-run',
    '--outdir',
    outdir,
    '--minify'
  ],
  { cwd: repoRoot, stdio: 'inherit' }
);

process.exit(result.status ?? 1);
