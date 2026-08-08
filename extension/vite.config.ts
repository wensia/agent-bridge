import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { crx } from '@crxjs/vite-plugin'
import manifest from './manifest.config.ts'

export default defineConfig({
  plugins: [react(), crx({ manifest })],
  build: {
    // 扩展是本地加载的，出问题时能直接读 dist 里的代码比省几 KB 重要。
    minify: false,
    sourcemap: true,
  },
  server: {
    // CRXJS 的 HMR 需要一个固定端口，避免每次重载扩展都要改配置。
    port: 5173,
    strictPort: true,
    // 共享协议在扩展目录之外（../shared/），dev 模式需要放行上级目录。
    fs: { allow: ['..'] },
  },
})
