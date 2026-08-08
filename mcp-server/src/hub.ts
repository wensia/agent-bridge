import { WebSocketServer, WebSocket } from 'ws'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { ErrorCode, HELLO_TIMEOUT_MS, PROTOCOL_VERSION, WRITE_ACTION_NAMES } from '../../shared/protocol.ts'
import type { ActionName, ActionParams, ActionResult, RpcError } from '../../shared/protocol.ts'
import type { Backend } from './backend.ts'
import { BridgeError } from './errors.ts'
import { clientProofMessage, hmacHex, secretEquals, serverProofMessage } from './auth.ts'

/** 附件走 WebSocket 传 base64，留足余量但别让一次误操作把内存打满。 */
const MAX_PAYLOAD_BYTES = 256 * 1024 * 1024

const EXTENSION_NOT_CONNECTED =
  '浏览器扩展没有连上来。请确认 Chrome 已打开、Agent Bridge 扩展已启用并已完成配对。'

type Pending =
  | {
      origin: 'local'
      action: string
      resolve: (value: unknown) => void
      reject: (err: Error) => void
      timer: NodeJS.Timeout
    }
  | { origin: WebSocket; action: string; originalId: string; timer: NodeJS.Timeout }

interface ClientState {
  role: 'unknown' | 'extension' | 'agent'
  clientId: string
  serverNonce: string
  helloTimer: NodeJS.Timeout | null
}

/**
 * Hub：抢到端口的那个 MCP 进程。同一条 WebSocket 上服务两类客户端，
 * 靠 v2 握手区分并鉴权：
 * - 扩展（role:'extension' + 配对码 + 扩展 Origin）：动作的真正执行者
 * - agent 客户端（role:'agent' + 配对码）：其他会话里没抢到端口的 MCP 进程
 *
 * 握手完成前只接受 hello，5 秒超时断开；角色一经确定不可更改。
 * 转发给扩展的请求会重新生成下游 id 并盖上 agentId——客户端提供的 id
 * 只在它自己的连接内有意义，不能直接当全局 key（会互相覆盖 pending）。
 */
export class Hub implements Backend {
  private wss: WebSocketServer | null = null
  private extension: WebSocket | null = null
  private agents = new Set<WebSocket>()
  private clients = new Map<WebSocket, ClientState>()
  private pending = new Map<string, Pending>()
  private secret: string
  private agentSessionId: string

  constructor(secret: string, agentSessionId: string) {
    this.secret = secret
    this.agentSessionId = agentSessionId
  }

  get connected(): boolean {
    return this.extension?.readyState === WebSocket.OPEN
  }

  start(port: number, host = '127.0.0.1'): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ port, host, maxPayload: MAX_PAYLOAD_BYTES })
      this.wss = wss
      // stdout 归 MCP 协议独占，任何日志都必须走 stderr。
      wss.on('listening', () => {
        console.error(`[agent-bridge] 本进程作为 hub，等待扩展接入 ws://${host}:${port}`)
        resolve()
      })
      wss.on('error', reject)
      wss.on('connection', (socket, req) => this.onConnection(socket, req))
    })
  }

  /* ------------------------------ 握手 ------------------------------ */

  private onConnection(socket: WebSocket, req: IncomingMessage): void {
    const state: ClientState = {
      role: 'unknown',
      clientId: '',
      serverNonce: randomUUID(),
      helloTimer: setTimeout(() => {
        console.error('[agent-bridge] 握手超时，断开')
        socket.terminate()
      }, HELLO_TIMEOUT_MS),
    }
    this.clients.set(socket, state)
    const origin = req.headers.origin
    // v3：连接一建立就发 challenge，secret 从不上链。
    socket.send(
      JSON.stringify({
        type: 'hello.challenge',
        serverNonce: state.serverNonce,
        protocolVersion: PROTOCOL_VERSION,
      }),
    )

    socket.on('message', (raw) => {
      let message: { type?: string; [key: string]: unknown }
      try {
        message = JSON.parse(String(raw))
      } catch {
        return
      }

      if (state.role === 'unknown') {
        // 握手完成前只接受 hello，其余一律忽略。
        if (message.type === 'hello') this.onHello(socket, state, message, origin)
        return
      }

      if (message.type === 'hello') {
        // 不允许二次握手或换角色。
        socket.close(4000, 'duplicate hello')
        return
      }
      if (message.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong', ts: message.ts }))
        return
      }
      if (message.type === 'pong') return

      if (state.role === 'extension' && message.type === 'response') {
        this.onExtensionResponse(message as { id: string; ok: boolean; result?: unknown; error?: RpcError })
      } else if (state.role === 'agent' && message.type === 'request') {
        this.onAgentRequest(socket, state, message as { id: string; action: string; timeoutMs?: number })
      }
    })

    socket.on('close', () => {
      if (state.helloTimer) clearTimeout(state.helloTimer)
      this.clients.delete(socket)
      if (state.role === 'agent') this.agents.delete(socket)
      if (state.role === 'extension' && this.extension === socket) {
        this.extension = null
        console.error('[agent-bridge] 扩展已断开')
        // 写动作此刻结果不可知——可能已执行也可能没执行，调用方绝不能直接重试。
        this.failAll((action) =>
          WRITE_ACTION_NAMES.has(action)
            ? new BridgeError(
                ErrorCode.OUTCOME_UNKNOWN,
                `动作 ${action} 在执行期间连接断开，结果未知。请先用 chatgpt_last_reply / chatgpt_status 核对页面状态，不要直接重试`,
              )
            : new BridgeError(ErrorCode.NOT_CONNECTED, '扩展在请求处理过程中断开了连接'),
        )
      }
    })
    socket.on('error', () => {})
  }

  private onHello(
    socket: WebSocket,
    state: ClientState,
    message: Record<string, unknown>,
    origin: string | undefined,
  ): void {
    const reject = (code: string, text: string) => {
      socket.send(JSON.stringify({ type: 'hello.error', code, message: text }))
      socket.close(4001, text)
      console.error(`[agent-bridge] 拒绝握手：${text}`)
    }

    const role = message.role
    if (role !== 'extension' && role !== 'agent') {
      return reject(ErrorCode.BAD_PARAMS, 'hello 必须显式声明 role: extension | agent')
    }
    // Origin 检查：浏览器强制 Origin 不可伪造，所以这条只挡网页——
    // 扩展连接必须来自 chrome-extension://，网页（http/https Origin）一律不许当 agent。
    if (role === 'extension' && !(typeof origin === 'string' && origin.startsWith('chrome-extension://'))) {
      return reject(ErrorCode.AUTH_FAILED, '扩展连接的 Origin 必须是 chrome-extension://')
    }
    if (role === 'agent' && typeof origin === 'string' && /^https?:/.test(origin)) {
      return reject(ErrorCode.AUTH_FAILED, '网页不能作为 agent 客户端')
    }
    if (message.protocolVersion !== PROTOCOL_VERSION) {
      return reject(
        ErrorCode.PROTOCOL_MISMATCH,
        `协议版本不兼容：对方 v${message.protocolVersion}，本端 v${PROTOCOL_VERSION}。请升级后重试`,
      )
    }
    const clientNonce = typeof message.clientNonce === 'string' ? message.clientNonce : ''
    const clientId = typeof message.clientId === 'string' && message.clientId ? message.clientId : ''
    const proof = typeof message.proof === 'string' ? message.proof : ''
    if (!clientNonce || !clientId || !proof) {
      return reject(ErrorCode.BAD_PARAMS, 'hello 缺少 clientNonce/clientId/proof')
    }
    const expected = hmacHex(
      this.secret,
      clientProofMessage({
        serverNonce: state.serverNonce,
        clientNonce,
        role,
        clientId,
        protocolVersion: PROTOCOL_VERSION,
      }),
    )
    if (!secretEquals(proof, expected)) {
      return reject(ErrorCode.AUTH_FAILED, '配对证明无效（配对码错误或 challenge 被重放）')
    }

    if (state.helloTimer) {
      clearTimeout(state.helloTimer)
      state.helloTimer = null
    }
    state.role = role
    state.clientId = clientId

    if (role === 'extension') {
      if (this.extension && this.extension.readyState === WebSocket.OPEN) {
        console.error('[agent-bridge] 新扩展接入，断开旧连接')
        this.extension.close(1000, 'replaced by new connection')
      }
      this.extension = socket
      console.error(`[agent-bridge] 扩展已连接（v${message.extensionVersion}）`)
    } else {
      this.agents.add(socket)
      console.error('[agent-bridge] agent 客户端接入')
    }

    socket.send(
      JSON.stringify({
        type: 'hello.ack',
        protocolVersion: PROTOCOL_VERSION,
        connectionId: state.clientId,
        serverProof: hmacHex(this.secret, serverProofMessage(state.serverNonce, clientNonce)),
      }),
    )
  }

  /* ---------------------------- 请求转发 ----------------------------- */

  private onAgentRequest(
    agent: WebSocket,
    state: ClientState,
    request: { id: string; action: string; timeoutMs?: number; deadlineAt?: number },
  ): void {
    // 已经过期的请求不再转发——到达时就没预算了，执行就是「超时后动作才执行」。
    if (typeof request.deadlineAt === 'number' && Date.now() > request.deadlineAt) {
      this.sendToAgent(agent, {
        id: request.id,
        ok: false,
        error: {
          code: ErrorCode.OUTCOME_UNKNOWN,
          message: `动作 ${request.action} 到达 hub 时已超过 deadline，未转发执行`,
        },
      })
      return
    }
    if (!this.connected) {
      this.sendToAgent(agent, {
        id: request.id,
        ok: false,
        error: { code: ErrorCode.NOT_CONNECTED, message: EXTENSION_NOT_CONNECTED },
      })
      return
    }
    // 下游 id 由 hub 重新生成：客户端给的 id 不能当全局 key，
    // 否则两个 agent 用同一个 id 会互相覆盖 pending。
    const downstreamId = randomUUID()
    const budget = (request.timeoutMs ?? 20_000) + 5_000
    const timer = setTimeout(() => {
      this.pending.delete(downstreamId)
      const isWrite = WRITE_ACTION_NAMES.has(request.action)
      this.sendToAgent(agent, {
        id: request.id,
        ok: false,
        error: isWrite
          ? {
              code: ErrorCode.OUTCOME_UNKNOWN,
              message: `动作 ${request.action} 已发出但超时未响应，结果未知。先核对页面状态，不要直接重试`,
            }
          : { code: ErrorCode.TIMEOUT, message: `动作 ${request.action} 超时` },
      })
    }, budget)
    this.pending.set(downstreamId, { origin: agent, action: request.action, originalId: request.id, timer })
    // 盖章调用方身份：扩展按 agentId 隔离「最近标签页」。
    this.extension!.send(JSON.stringify({ ...request, id: downstreamId, agentId: state.clientId }))
  }

  private onExtensionResponse(message: {
    id: string
    ok: boolean
    result?: unknown
    error?: RpcError
  }): void {
    const pending = this.pending.get(message.id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(message.id)

    if (pending.origin === 'local') {
      if (message.ok) pending.resolve(message.result)
      else pending.reject(toBridgeError(message.error))
    } else if (pending.origin.readyState === WebSocket.OPEN) {
      // 送回时换回调用方自己的 id。
      this.sendToAgent(pending.origin, { ...message, id: pending.originalId })
    }
  }

  private sendToAgent(
    agent: WebSocket,
    payload: { id: string; ok: boolean; result?: unknown; error?: { code: string; message: string } },
  ): void {
    // 必须带 type: 'response'——缺了它 AgentLink 会静默丢弃（S-01.1 的教训）。
    if (agent.readyState === WebSocket.OPEN) {
      agent.send(JSON.stringify({ type: 'response', ...payload }))
    }
  }

  private failAll(makeError: (action: string) => BridgeError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      const err = makeError(pending.action)
      if (pending.origin === 'local') {
        pending.reject(err)
      } else {
        this.sendToAgent(pending.origin, {
          id: pending.originalId,
          ok: false,
          error: { code: err.code, message: err.message },
        })
      }
    }
    this.pending.clear()
  }

  async call<A extends ActionName>(
    action: A,
    params: ActionParams[A],
    timeoutMs = 20_000,
  ): Promise<ActionResult[A]> {
    if (!this.connected || !this.extension) {
      throw new BridgeError(ErrorCode.NOT_CONNECTED, EXTENSION_NOT_CONNECTED)
    }
    const id = randomUUID()
    return new Promise<ActionResult[A]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        // 写动作已发出，超时只说明没等到响应，不代表没执行。
        if (WRITE_ACTION_NAMES.has(action)) {
          reject(
            new BridgeError(
              ErrorCode.OUTCOME_UNKNOWN,
              `动作 ${action} 已发出但 ${timeoutMs}ms 内没有响应，结果未知。先核对页面状态，不要直接重试`,
            ),
          )
        } else {
          reject(new BridgeError(ErrorCode.TIMEOUT, `动作 ${action} 超过 ${timeoutMs}ms 没有返回`))
        }
      }, timeoutMs)
      this.pending.set(id, { origin: 'local', action, resolve: resolve as (v: unknown) => void, reject, timer })
      this.extension!.send(JSON.stringify({ type: 'request', id, action, params, timeoutMs, deadlineAt: Date.now() + timeoutMs, agentId: this.agentSessionId }))
    })
  }

  async stop(): Promise<void> {
    this.failAll((action) =>
      WRITE_ACTION_NAMES.has(action)
        ? new BridgeError(
            ErrorCode.OUTCOME_UNKNOWN,
            `动作 ${action} 在 hub 退出时结果未知。先核对页面状态，不要直接重试`,
          )
        : new BridgeError(ErrorCode.NOT_CONNECTED, 'hub 进程正在退出'),
    )
    // 跟踪过的所有连接都要关——沉默连接会让 wss.close 一直等，阻塞端口接管。
    for (const socket of this.clients.keys()) {
      try {
        socket.close(1000, 'server shutdown')
      } catch {
        /* 已关闭 */
      }
    }
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve()
      this.wss.close(() => resolve())
    })
  }
}

function toBridgeError(error: RpcError | undefined): BridgeError {
  const e = error ?? { code: ErrorCode.INTERNAL, message: '未知错误' }
  return new BridgeError(e.code, e.message, e.detail)
}
