// 端到端冒烟测试：拉起真实的 MCP server，再用一个假扩展接管 WebSocket 侧，
// 验证 MCP 工具调用能一路走到动作、并且 wait_reply 的完成判据符合预期。
// 不需要 Chrome，改完代码可以直接跑：node scripts/smoke-test.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { WebSocket } from 'ws'
import { createHmac, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = '8799'
// 测试用配对码：通过环境变量注入，避免污染真实 secret 文件
const TEST_SECRET = 'smoke-test-secret-0123456789abcdef'
process.env.AGENT_BRIDGE_SECRET = TEST_SECRET

const hmac = (msg, secret = TEST_SECRET) => createHmac('sha256', secret).update(msg).digest('hex')

/** v3 握手：等 challenge，回 HMAC 证明，校验 ack 里的服务端证明。 */
function v3Hello(ws, { role, clientId, secret = TEST_SECRET, version = 3 }) {
  const clientNonce = randomUUID()
  ws.on('message', function onMsg(raw) {
    const m = JSON.parse(String(raw))
    if (m.type === 'hello.challenge') {
      ws.send(JSON.stringify({
        type: 'hello',
        role,
        protocolVersion: version,
        clientId,
        clientNonce,
        proof: hmac([m.serverNonce, clientNonce, role, clientId, String(version)].join('|'), secret),
        ...(role === 'extension' ? { extensionVersion: '0.4.0', userAgent: 'smoke' } : {}),
      }))
    }
  })
}

let failures = 0
function check(label, condition, extra = '') {
  if (condition) {
    console.log(`  ✓ ${label}`)
  } else {
    failures += 1
    console.log(`  ✗ ${label} ${extra}`)
  }
}

/* ---------------------------- 假的 ChatGPT 页面 ---------------------------- */

// 用一个最小状态机模拟真实时序：发送后先进入生成中，几轮之后才给出完整回复。
const fake = {
  messageCount: 0,
  state: 'idle',
  lastText: null,
  generatingRounds: 0,
}

const REPLY = '这是模型的回复。\n\n```ts\nconst answer = 42\n```'

/* --------------------------- 假扩展（带自动重连） --------------------------- */

let fakeWs = null
let fakeStopped = false
// 记录每个请求带来的 agentId，验证 hub 的调用方盖章
const seenAgentIds = []

function connectFakeExtension() {
  // hub 要求扩展角色必须带 chrome-extension:// Origin；Node 端要显式补上
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, {
    headers: { origin: 'chrome-extension://smoke-test' },
  })
  fakeWs = ws
  ws.on('open', () => {
    v3Hello(ws, { role: 'extension', clientId: 'smoke-ext' })
  })
  ws.on('message', (raw) => {
    const message = JSON.parse(String(raw))
    if (message.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts: message.ts }))
      return
    }
    if (message.type !== 'request') return
    seenAgentIds.push(message.agentId)
    try {
      const result = handleAction(message.action, message.params)
      ws.send(JSON.stringify({ type: 'response', id: message.id, ok: true, result }))
    } catch (error) {
      ws.send(JSON.stringify({ type: 'response', id: message.id, ok: false, error }))
    }
  })
  ws.on('close', () => {
    // 模拟真实扩展的自动重连：hub 换人后扩展要能自己接回来。
    if (!fakeStopped) setTimeout(connectFakeExtension, 300)
  })
  ws.on('error', () => {})
  return new Promise((resolve) => ws.on('open', resolve))
}

function handleAction(action, params) {  switch (action) {
    case 'session.status':
      return { tabs: [{ tabId: 1, url: 'https://chatgpt.com/', title: 'ChatGPT', active: true }], extensionVersion: '0.1.0' }
    case 'chat.status': {
      if (fake.state === 'generating') {
        fake.generatingRounds -= 1
        if (fake.generatingRounds <= 0) {
          fake.state = 'idle'
          fake.lastText = REPLY
          fake.messageCount += 1
        }
      }
      return { state: fake.state, messageCount: fake.messageCount, url: 'https://chatgpt.com/c/abc' }
    }
    case 'chat.lastMessage': {
      if (fake.lastText === null) throw { code: 'ELEMENT_NOT_FOUND', message: '会话里还没有助手回复' }
      return {
        role: 'assistant',
        text: fake.lastText,
        codeBlocks: [{ lang: 'ts', code: 'const answer = 42' }],
        complete: fake.state !== 'generating',
        messageCount: fake.messageCount,
      }
    }
    case 'chat.send':
      fake.messageCount += 1
      fake.state = 'generating'
      fake.generatingRounds = 2
      return { submitted: true, chars: params.text.length }
    case 'chat.link':
      return { url: 'https://chatgpt.com/c/abc', conversationId: 'abc' }
    case 'tabs.ensure':
      return { tabId: 1, url: 'https://chatgpt.com/', title: 'ChatGPT', active: true }
    default:
      throw { code: 'UNSUPPORTED_ACTION', message: `假扩展不支持 ${action}` }
  }
}

/* --------------------------------- 主流程 --------------------------------- */

const transport = new StdioClientTransport({
  command: 'node',
  args: [resolve(ROOT, 'src/index.ts')],
  env: { ...process.env, AGENT_BRIDGE_PORT: PORT },
  stderr: 'pipe',
})

const client = new Client({ name: 'agent-bridge-smoke', version: '0.1.0' })
await client.connect(transport)
console.log('MCP server 已连接')

const { tools } = await client.listTools()
console.log(`\n注册的工具（${tools.length}）：`)
for (const tool of tools) console.log(`  - ${tool.name}`)
check('工具数量为 14', tools.length === 14, `实际 ${tools.length}`)

// 内置协作协议：prompts 列表 + 组合输出
const { prompts } = await client.listPrompts()
check(
  '注册了 3 个协作 prompt',
  ['chatgpt_discuss', 'chatgpt_review', 'chatgpt_implement'].every((n) =>
    prompts.some((p) => p.name === n),
  ),
)
const promptResult = await client.getPrompt({
  name: 'chatgpt_discuss',
  arguments: { task: '评估迁移到 GitHub 传递上下文' },
})
const promptText = promptResult.messages.map((m) => m.content.text).join('\n')
check('prompt 组合了共享协议', promptText.includes('双代理协作协议'))
check('prompt 组合了模式专章', promptText.includes('探讨方案'))
check('prompt 带上了用户任务', promptText.includes('评估迁移到 GitHub 传递上下文'))

const guide = await client.callTool({
  name: 'chatgpt_collab_guide',
  arguments: { mode: 'review', task: '审查导入模块' },
})
check('guide 工具返回完整协议', !guide.isError && guide.content[0].text.includes('最终报告格式'))
check('guide 工具包含模式内容', guide.content[0].text.includes('代码审查'))

// 扩展没连上时，工具应该给出可自救的提示而不是崩掉。
const beforeConnect = await client.callTool({ name: 'chatgpt_status', arguments: {} })
check('扩展未连接时 chatgpt_status 仍能返回', beforeConnect.content[0].text.includes('connected'))

console.log('\n接入假扩展…')
await connectFakeExtension()
await new Promise((r) => setTimeout(r, 300))

console.log('\n用例：状态查询')
const status = await client.callTool({ name: 'chatgpt_status', arguments: {} })
check('报告已连接', status.content[0].text.includes('"connected": true'))
check('带出标签页信息', status.content[0].text.includes('chatgpt.com'))

console.log('\n用例：发送 prompt')
const sent = await client.callTool({ name: 'chatgpt_send', arguments: { text: '你好，请回答。' } })
check('发送成功', !sent.isError && sent.content[0].text.includes('"submitted": true'))
check('返回会话链接', sent.content[0].text.includes('conversationId'))

console.log('\n用例：等待回复')
const started = Date.now()
const reply = await client.callTool({
  name: 'chatgpt_wait_reply',
  arguments: { timeout_seconds: 20, poll_seconds: 0.2 },
})
const waited = Date.now() - started
check('拿到完整回复', !reply.isError && reply.content[0].text.includes('const answer = 42'))
check('识别出代码块', reply.content[0].text.includes('代码块数量：1'))
check('确实等到生成结束才返回', waited >= 400, `耗时 ${waited}ms`)

console.log('\n用例：错误翻译')
const clickResult = await client.callTool({ name: 'page_click', arguments: { selector: '#nope' } })
check('未支持的动作被标为错误', clickResult.isError === true)

console.log('\n用例：断连处理')
fakeStopped = true
fakeWs?.close()
await new Promise((r) => setTimeout(r, 300))
const afterClose = await client.callTool({ name: 'chatgpt_send', arguments: { text: 'x' } })
check('断连后给出明确提示', afterClose.isError && afterClose.content[0].text.includes('扩展'))
fakeStopped = false
await connectFakeExtension()
await new Promise((r) => setTimeout(r, 500))

console.log('\n用例：握手鉴权')
const rejected = await new Promise((resolve) => {
  const bad = new WebSocket(`ws://127.0.0.1:${PORT}`)
  bad.on('open', () => {
    v3Hello(bad, { role: 'agent', clientId: 'bad', secret: 'wrong-secret-0000000000000000' })
  })
  bad.on('message', (raw) => {
    const m = JSON.parse(String(raw))
    if (m.type === 'hello.error') resolve(m)
  })
  bad.on('close', () => resolve(null))
  setTimeout(() => resolve(null), 3000)
})
check('错误配对码被明确拒绝', rejected?.code === 'AUTH_FAILED', JSON.stringify(rejected))

const badVersion = await new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`)
  ws.on('open', () => {
    v3Hello(ws, { role: 'agent', clientId: 'old', version: 99 })
  })
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw))
    if (m.type === 'hello.error') resolve(m)
  })
  setTimeout(() => resolve(null), 3000)
})
check('协议版本不匹配被拒绝', badVersion?.code === 'PROTOCOL_MISMATCH')

// 裸发 request（跳过握手）：hub 应直接忽略，不会转发给扩展
const preAuth = await new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`)
  ws.on('open', () => {
    ws.send(JSON.stringify({ type: 'request', id: 'x1', action: 'session.status', params: {} }))
  })
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw))
    if (m.type !== 'hello.challenge') resolve(m) // challenge 之外的任何响应都说明泄露了
  })
  setTimeout(() => resolve('only-challenge'), 1500)
})
check('握手前的 request 被忽略', preAuth === 'only-challenge', JSON.stringify(preAuth))

console.log('\n用例：多会话共用（第二个 MCP 进程作为客户端接入）')
const transport2 = new StdioClientTransport({
  command: 'node',
  args: [resolve(ROOT, 'src/index.ts')],
  env: { ...process.env, AGENT_BRIDGE_PORT: PORT },
  stderr: 'pipe',
})
const client2 = new Client({ name: 'agent-bridge-smoke-2', version: '0.1.0' })
await client2.connect(transport2)
const viaSecond = await client2.callTool({ name: 'chatgpt_status', arguments: {} })
check(
  '第二个会话经 hub 转发调用成功',
  !viaSecond.isError && viaSecond.content[0].text.includes('"connected": true'),
)
check(
  'hub 给每个调用方盖了不同的 agentId 章',
  seenAgentIds.length >= 2 && new Set(seenAgentIds).size >= 2 && seenAgentIds.every(Boolean),
  `实际: ${JSON.stringify(seenAgentIds)}`,
)

console.log('\n用例：hub 退出后客户端自动接管')
await client.close() // 关掉 hub 所在的进程
let promoted = false
for (let i = 0; i < 30; i += 1) {
  await new Promise((r) => setTimeout(r, 500))
  const r = await client2.callTool({ name: 'chatgpt_status', arguments: {} }).catch(() => null)
  if (r && !r.isError && r.content[0].text.includes('"connected": true')) {
    promoted = true
    break
  }
}
check('client2 接管端口且假扩展自动重连', promoted)

fakeStopped = true
fakeWs?.close()
await client2.close()

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
