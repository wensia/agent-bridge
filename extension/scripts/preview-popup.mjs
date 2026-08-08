// 生成 dist/preview.html：mock 掉 chrome API，让 popup 能在普通标签页里渲染，
// 用于视觉核对（构建通过不等于视觉正确）。产物文件名带 hash，所以从真实入口里解析。
//
//   npm run build && npm run preview:popup
//   → http://127.0.0.1:4173/preview.html?s=connected|disconnected|granted
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = resolve(ROOT, 'dist/src/popup/index.html')

let entryHtml
try {
  entryHtml = readFileSync(ENTRY, 'utf8')
} catch {
  console.error('找不到 dist/src/popup/index.html，先跑 npm run build')
  process.exit(1)
}

const script = entryHtml.match(/src="([^"]+\.js)"/)?.[1]
const style = entryHtml.match(/href="([^"]+\.css)"/)?.[1]
if (!script || !style) {
  console.error('无法从 popup 入口解析出 js/css 引用，构建产物结构可能变了')
  process.exit(1)
}

const preview = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>Agent Bridge — 预览</title>
    <script>
      // 由 scripts/preview-popup.mjs 生成，不是扩展产物。
      const now = Date.now()
      const SCENARIOS = {
        connected: {
          connection: { state: 'connected', detail: 'ws://127.0.0.1:8767' },
          settings: { bridgeUrl: 'ws://127.0.0.1:8767', desiredConnected: true, pairingSecret: 'demo' },
          hasAllUrls: false,
          tabs: [
            { tabId: 308513302, url: 'https://chatgpt.com/', title: 'ChatGPT', active: true },
            { tabId: 308513041, url: 'https://chatgpt.com/c/abc', title: '孕囊大小与人流', active: false },
          ],
          log: [
            { ts: now - 240000, level: 'error', message: '连接断开（code=1006），准备重连' },
            { ts: now - 180000, level: 'warn', message: '连接断开（code=1006），准备重连' },
            { ts: now - 120000, level: 'info', message: '已连接 ws://127.0.0.1:8767' },
            { ts: now - 60000, level: 'info', message: 'chat.status 完成（42ms）' },
            { ts: now - 30000, level: 'info', message: 'chat.send 完成（1284ms）' },
            { ts: now - 10000, level: 'error', message: 'chat.lastMessage 失败：ELEMENT_NOT_FOUND 会话里还没有助手回复' },
          ],
        },
        disconnected: {
          connection: { state: 'disconnected', detail: 'code=1006' },
          settings: { bridgeUrl: 'ws://127.0.0.1:8767', desiredConnected: true, pairingSecret: 'demo' },
          hasAllUrls: false,
          tabs: [],
          log: [],
        },
        granted: {
          connection: { state: 'connecting', detail: 'ws://127.0.0.1:8767' },
          settings: { bridgeUrl: 'ws://127.0.0.1:8767', desiredConnected: false, pairingSecret: '' },
          hasAllUrls: true,
          tabs: [{ tabId: 308513302, url: 'https://chatgpt.com/', title: 'ChatGPT', active: true }],
          log: [{ ts: now, level: 'info', message: '正在连接 ws://127.0.0.1:8767' }],
        },
      }
      const scenario = new URLSearchParams(location.search).get('s') ?? 'connected'
      window.chrome = { runtime: { sendMessage: async () => SCENARIOS[scenario] } }
    </script>
    <script type="module" crossorigin src="${script}"></script>
    <link rel="stylesheet" crossorigin href="${style}" />
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`

const out = resolve(ROOT, 'dist/preview.html')
writeFileSync(out, preview)
console.log(`生成 ${out}`)
console.log('启动预览： npx http-server dist -p 4173  或  python3 -m http.server 4173 -d dist')
