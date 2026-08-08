// 手动驱动工具序列，用于调试和验收。拉起 MCP server，等扩展接入，然后按顺序执行。
//
//   node mcp-server/scripts/drive.mjs '[{"tool":"chatgpt_status"}]'
//   node mcp-server/scripts/drive.mjs '[{"tool":"page_query","args":{"selector":"button"}}]'
//
// 注意：这个脚本会真的操作浏览器。写操作（发送、上传、点击）请自行确认过再跑。
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const raw = process.argv[2]
if (!raw) {
  console.error('用法: node drive.mjs \'[{"tool":"chatgpt_status","args":{}}]\'')
  process.exit(1)
}
const steps = JSON.parse(raw)

const transport = new StdioClientTransport({
  command: 'node',
  args: [resolve(ROOT, 'src/index.ts')],
  stderr: 'pipe',
})
const client = new Client({ name: 'agent-bridge-drive', version: '0.1.0' })
await client.connect(transport)

async function call(tool, args = {}) {
  const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120_000 })
  return { ok: !r.isError, text: r.content.map((c) => c.text).join('\n') }
}

// 扩展靠自己的退避重连，server 刚起来时它未必已经接上。
const deadline = Date.now() + 45_000
let ready = false
while (Date.now() < deadline) {
  const r = await call('chatgpt_status')
  if (r.ok && r.text.includes('"connected": true')) {
    ready = true
    break
  }
  await new Promise((done) => setTimeout(done, 1500))
}
if (!ready) {
  console.error('扩展在 45 秒内没有接入')
  await client.close()
  process.exit(1)
}

for (const [i, step] of steps.entries()) {
  console.log(`\n===== ${i + 1}. ${step.tool} ${JSON.stringify(step.args ?? {})} =====`)
  const r = await call(step.tool, step.args ?? {})
  console.log(r.ok ? r.text : `【失败】${r.text}`)
  if (!r.ok && step.stopOnError !== false) {
    console.error('\n该步骤失败，中止后续步骤。')
    break
  }
  if (step.waitMs) await new Promise((done) => setTimeout(done, step.waitMs))
}

await client.close()
process.exit(0)
