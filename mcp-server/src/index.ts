#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ErrorCode } from '../../shared/protocol.ts'
import type { Backend } from './backend.ts'
import { loadPairingSecret } from './auth.ts'
import { BridgeError } from './errors.ts'
import { Hub } from './hub.ts'
import { AgentLink } from './link.ts'
import { registerPrompts } from './prompts.ts'
import { registerTools } from './tools.ts'

const PORT = Number(process.env.AGENT_BRIDGE_PORT ?? 8767)
const HOST = process.env.AGENT_BRIDGE_HOST ?? '127.0.0.1'
const PROMOTE_RETRY_MS = 2_000

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`[agent-bridge] AGENT_BRIDGE_PORT 不合法：${process.env.AGENT_BRIDGE_PORT}`)
  process.exit(1)
}
if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
  console.error(`[agent-bridge] 拒绝监听非本机地址 ${HOST}：该通道能驱动已登录的浏览器，不应暴露到网络`)
  process.exit(1)
}

const secret = loadPairingSecret()

/**
 * 进程级稳定的 agent 身份：无论本进程当前是 hub 还是 client，
 * 对扩展呈现的都是同一个 agentId——否则 hub 换人时标签页分桶会错继承（B-01.1）。
 */
const agentSessionId = randomUUID()

/**
 * 多会话共用一个扩展的选主机制：
 * 每个 Claude/Codex 会话都会拉起自己的 MCP 进程，而扩展只有一个连接。
 * 抢到端口的进程成为 hub；没抢到的作为客户端转发；hub 退出后客户端自动接管。
 * 这样不需要额外守护进程，也不要求用户关心谁先谁后。
 */
let current: Backend | null = null
let promoteTimer: NodeJS.Timeout | null = null

const backend: Backend = {
  get connected() {
    return current?.connected ?? false
  },
  call(action, params, timeoutMs) {
    if (!current) {
      return Promise.reject(new BridgeError(ErrorCode.NOT_CONNECTED, 'agent-bridge 尚未就绪，稍后重试'))
    }
    return current.call(action, params, timeoutMs)
  },
  async stop() {
    if (promoteTimer) clearTimeout(promoteTimer)
    await current?.stop()
  },
}

async function tryBecomeHub(): Promise<boolean> {
  const hub = new Hub(secret, agentSessionId)
  try {
    await hub.start(PORT, HOST)
  } catch (err) {
    // 只有"端口被占"才意味着另有 hub；其他错误（权限、配置）要直接暴露，
    // 不能误判成 client 模式无限重试。
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EADDRINUSE') throw err
    return false
  }
  if (current && current !== hub) void current.stop()
  current = hub
  return true
}

async function becomeClient(): Promise<void> {
  const link = new AgentLink(`ws://${HOST}:${PORT}`, secret, agentSessionId)
  link.onDead = () => {
    console.error('[agent-bridge] 与 hub 的连接断开，尝试接管端口')
    schedulePromote()
  }
  try {
    await link.connect()
    current = link
  } catch {
    console.error('[agent-bridge] 暂时连不上 hub，稍后重试接管')
    schedulePromote()
  }
}

function schedulePromote(): void {
  if (promoteTimer) return
  promoteTimer = setTimeout(() => {
    promoteTimer = null
    void (async () => {
      try {
        if (await tryBecomeHub()) return
        await becomeClient()
      } catch (err) {
        console.error(`[agent-bridge] 接管失败：${err instanceof Error ? err.message : String(err)}`)
      }
    })()
  }, PROMOTE_RETRY_MS)
}

try {
  if (!(await tryBecomeHub())) {
    await becomeClient()
  }
} catch (err) {
  console.error(`[agent-bridge] 启动失败：${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

const server = new McpServer({ name: 'agent-bridge', version: '0.3.0' })
registerTools(server, backend)
registerPrompts(server)

let shuttingDown = false
async function shutdown(reason: string): Promise<never> {
  if (shuttingDown) process.exit(0)
  shuttingDown = true
  console.error(`[agent-bridge] ${reason}，正在退出`)
  await backend.stop()
  process.exit(0)
}

const transport = new StdioServerTransport()

/**
 * 客户端断开（正常退出或崩溃）后必须跟着退出。
 * 否则进程会活下来继续占着 8767，下一次启动就会因端口被占直接失败 ——
 * 而占用者正是上一个自己。
 */
transport.onclose = () => {
  void shutdown('stdio 已关闭')
}
process.stdin.on('end', () => {
  void shutdown('stdin 已结束')
})

await server.connect(transport)
console.error('[agent-bridge] MCP server 已就绪（stdio）')

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown(`收到 ${signal}`)
  })
}
