// 轮询等待指定会话出现「新的完整回复」——绕过 wait_reply 的进程级 baseline 限制：
// 每次调用都是新进程，没有基线，所以直接对比旧回复特征串。
//   node mcp-server/scripts/wait-new-reply.mjs <conversation> <旧回复特征串> [超时秒]
//   特征串以 + 开头时反转为「必须包含」：用于长会话里旧回复太多、排除法不可靠的场景。
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const [conversation, markerArg, timeoutArg] = process.argv.slice(2)
const timeoutMs = Number(timeoutArg ?? 1800) * 1000
if (!conversation || !markerArg) {
  console.error('用法: wait-new-reply.mjs <conversation> <特征串|+必须包含串> [超时秒]')
  process.exit(1)
}
const mustContain = markerArg.startsWith('+')
const marker = mustContain ? markerArg.slice(1) : markerArg

const transport = new StdioClientTransport({
  command: 'node',
  args: [resolve(ROOT, 'src/index.ts')],
  stderr: 'pipe',
})
const client = new Client({ name: 'agent-bridge-waiter', version: '0.1.0' })
await client.connect(transport)

async function call(tool, args) {
  const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 60_000 })
  const text = r.content.map((c) => c.text).join('\n')
  return { ok: !r.isError, text }
}

/**
 * 「会话里还没有助手回复」不是故障：ChatGPT Pro 在深度推理阶段可以几十分钟不产出
 * 任何 assistant turn。把它算成读取失败会让自愈逻辑在推理途中刷新页面，纯属添乱。
 */
function isThinkingNotFailure(text) {
  return text.includes('还没有助手回复')
}

const deadline = Date.now() + timeoutMs
let round = 0
let failures = 0
while (Date.now() < deadline) {
  round += 1
  const res = await call('chatgpt_last_reply', { conversation }).catch(() => null)
  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false })
  if (res && !res.ok && isThinkingNotFailure(res.text)) {
    // 还在推理、尚未产出回复：正常等待，不计入失败，绝不触发自愈刷新。
    // 但「还在推理」不能无限接受——页面报出后端故障时必须停下来，不然会空等到超时。
    failures = 0
    const st = await call('chatgpt_status', { conversation }).catch(() => null)
    const trouble = st?.text?.includes('"trouble"') ? st.text : null
    if (trouble && /"fatal":\s*true/.test(trouble)) {
      console.error(`\n[${now}] 本轮回复的后端请求已失败，生成中断，停止等待：\n${trouble}`)
      await client.close()
      process.exit(2)
    }
    console.log(`[${now}] 第${round}轮 仍在推理（尚未产出助手回复）${trouble ? '｜页面有非致命告警' : ''}`)
    await new Promise((r) => setTimeout(r, 20_000))
    continue
  }
  const text = res?.ok ? res.text : null
  if (!text) {
    failures += 1
    // 每轮都输出，失败也输出——沉默的监听器等于没有监听器。
    console.log(`[${now}] 第${round}轮 读取失败（连续 ${failures} 次）${res ? `：${res.text.slice(0, 80)}` : ''}`)
    if (failures >= 3) {
      // 标签页可能被 Chrome 回收成僵尸：自愈刷新后继续等。
      console.log(`[${now}] 连续失败，尝试 chatgpt_reload 自愈`)
      await call('chatgpt_reload', { conversation }).catch(() => null)
      failures = 0
      await new Promise((r) => setTimeout(r, 8_000))
      continue
    }
  } else {
    failures = 0
    const complete = text.startsWith('complete=true')
    // mustContain 模式：命中特征串才算目标回复；否则用排除法。
    const hit = mustContain ? text.includes(marker) : !text.includes(marker)
    console.log(`[${now}] 第${round}轮 complete=${complete} 命中=${hit} 长度=${text.length}`)
    if (complete && hit) {
      console.log('\n===== 新回复 =====')
      console.log(text)
      await client.close()
      process.exit(0)
    }
  }
  await new Promise((r) => setTimeout(r, 20_000))
}
console.error('等待超时')
await client.close()
process.exit(1)
