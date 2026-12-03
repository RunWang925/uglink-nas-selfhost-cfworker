import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // 配置文件位于 test/ 下，显式锁定项目根目录，避免 include 路径相对于 test/ 解析
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    environment: 'node',
    include: ['test/console/**/*.test.ts'],
    testTimeout: 5_000
  }
});
