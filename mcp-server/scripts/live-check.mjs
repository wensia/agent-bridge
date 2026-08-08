// 连真实 Chrome 做只读自检：拉起 MCP server，等扩展接入，然后走一遍不改变任何状态的工具。
// 只读 —— 不发消息、不上传附件、不点页面元素，不会在你的 ChatGPT 会话里留下任何痕迹。
//
//   node mcp-server/scripts/live-check.mjs      （或 npm run check:live）
//
// 前提：Chrome 已打开、Agent Bridge 扩展已启用，且 8767 端口没有别的实例占着。
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WAIT_FOR_EXTENSION_MS = 45_000

const transport = new StdioClientTransport({
  command: 'node',
  args: [resolve(ROOT, 'src/index.ts')],
  stderr: 'pipe',
})
const client = new Client({ name: 'agent-bridge-live-check', version: '0.1.0' })
await client.connect(transport)
console.log('MCP server 已启动')

const text = (r) => r.content.map((c) => c.text).join('\n')

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args })
  return { ok: !result.isError, text: text(result) }
}

// 扩展是客户端，server 重启后它要靠自己的退避重连接上来。
process.stdout.write('等待扩展接入')
const deadline = Date.now() + WAIT_FOR_EXTENSION_MS
let status = null
while (Date.now() < deadline) {
  const r = await call('chatgpt_status')
  if (r.ok && r.text.includes('"connected": true')) {
    status = r.text
    break
  }
  process.stdout.write('.')
  await new Promise((done) => setTimeout(done, 1500))
}
console.log('')

if (!status) {
  console.error('\n扩展在 45 秒内没有接入。检查：Chrome 是否开着、扩展是否启用、popup 里的地址是否是 ws://127.0.0.1:8767')
  await client.close()
  process.exit(1)
}

console.log('\n=== 1. 桥接与页面状态 ===')
console.log(status)

const parsed = JSON.parse(status)
if (parsed.tabs.length === 0) {
  console.log('\n没有打开的 ChatGPT 标签页，后续只读用例跳过。')
  console.log('（要完整验证的话，先在 Chrome 里打开一个 chatgpt.com 标签页再跑一次）')
  await client.close()
  process.exit(0)
}

console.log('\n=== 2. 当前会话链接 ===')
const link = await call('chatgpt_link')
console.log(link.text)

console.log('\n=== 3. 读取最后一条回复（只读） ===')
const last = await call('chatgpt_last_reply')
const preview = last.text.length > 600 ? `${last.text.slice(0, 600)}\n…（截断）` : last.text
console.log(preview)

console.log('\n=== 4. 通用页面权限探测 ===')
const page = await call('page_text', { selector: 'title', max_chars: 200 })
console.log(page.ok ? page.text : `未授权或不可用：${page.text}`)

console.log('\n只读自检结束，没有向会话发送任何内容。')
await client.close()
process.exit(0)
