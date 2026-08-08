import { ErrorCode, HELLO_TIMEOUT_MS, PROTOCOL_VERSION } from '../shared/protocol'
import type { ClientMessage, RpcRequest, RpcResponse, ServerMessage } from '../shared/protocol'
import { toRpcError } from '../shared/errors'
import { dispatch } from './actions'
import { getSettings, log, setSettings } from './settings'

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'pairing_required'

const STATE_KEY = 'connection'

/**
 * 20s 一次心跳。MV3 的 service worker 空闲 30s 就会被回收，
 * 而 WebSocket 收发消息算「活动」，心跳既探活也顺带续命。
 */
const HEARTBEAT_MS = 20_000
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 30_000

/*
 * 连接状态机的两条核心规则（B-03 的教训）：
 *
 * 1. generation。每次 connect/disconnect 都递增。所有 socket 回调先检查
 *    「我还是不是当前这代连接」，不是就直接返回——旧连接的 onclose 绝不能
 *    清掉新连接的心跳和状态。每个 await 之后都要重检。
 * 2. 单飞。connect() 并发调用共享同一个 connectPromise，不会有两个 socket
 *    同时被创建。定时器跟随连接实例（存进 conn 对象），不混用全局变量。
 *
 * 认证规则（B-02.1 的教训）：收到 hello.ack 且 serverProof 校验通过之前，
 * 任何 request 都直接断开——抢注端口的假 hub 拿不到配对码，
 * 但驱动扩展根本不需要配对码，除非扩展坚持先验证服务端。
 */

interface Conn {
  ws: WebSocket
  gen: number
  heartbeat: ReturnType<typeof setInterval> | null
  /** 是否已通过双向认证。 */
  authenticated: boolean
  /** 收到 ack 后验签是异步的，这扇窗口里到达的合法 request 要排队等验签结果，不能当攻击断开。 */
  authPromise: Promise<boolean> | null
  clientNonce: string
  serverNonce: string | null
  /** 收到的 serverProof，待验签。 */
  pendingAckProof: string | null
}

let conn: Conn | null = null
let connectPromise: Promise<void> | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let generation = 0
let attempt = 0

async function setState(state: ConnectionState, detail?: string): Promise<void> {
  await chrome.storage.session.set({ [STATE_KEY]: { state, detail, ts: Date.now() } })
}

export async function getState(): Promise<{ state: ConnectionState; detail?: string }> {
  const stored = await chrome.storage.session.get(STATE_KEY)
  const value = stored[STATE_KEY] as { state: ConnectionState; detail?: string } | undefined
  return value ?? { state: 'disconnected' }
}

/** 发送只允许用捕获的连接实例，且必须仍是当前代。 */
function sendOn(connection: Conn, message: ClientMessage): void {
  if (connection !== conn || connection.gen !== generation) return
  if (connection.ws.readyState === WebSocket.OPEN) {
    connection.ws.send(JSON.stringify(message))
  }
}

/** 恒定时间比较，避免时序侧信道。 */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** HMAC-SHA256（hex），与 mcp-server/src/auth.ts 的规范化输入保持一致。 */
async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('')
}

function teardown(connection: Conn): void {
  if (connection.heartbeat !== null) clearInterval(connection.heartbeat)
  connection.heartbeat = null
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS)
  attempt += 1
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    void connect()
  }, delay)
}

export async function connect(): Promise<void> {
  if (connectPromise) return connectPromise
  // finally 只能清掉自己这个 promise——disconnect 置空后新建的 connectPromise
  // 不能被旧 promise 的 finally 误清（复验 B-03）。
  const p = doConnect().finally(() => {
    if (connectPromise === p) connectPromise = null
  })
  connectPromise = p
  return p
}

async function doConnect(): Promise<void> {
  if (conn && (conn.ws.readyState === WebSocket.OPEN || conn.ws.readyState === WebSocket.CONNECTING)) {
    return
  }
  const gen = ++generation
  const settings = await getSettings()
  if (generation !== gen) return // await 期间被 disconnect 废止

  if (!settings.pairingSecret) {
    await setState('pairing_required', '尚未配对：把 MCP server 的配对码粘贴到 popup 里')
    return
  }
  await setState('connecting', settings.bridgeUrl)
  if (generation !== gen) return

  let ws: WebSocket
  try {
    ws = new WebSocket(settings.bridgeUrl)
  } catch (err) {
    await log('error', `WebSocket 地址不合法：${settings.bridgeUrl}`)
    await setState('disconnected', err instanceof Error ? err.message : String(err))
    return
  }
  if (generation !== gen) {
    // 创建出来后才发现已失效：必须显式关闭，不能让回调 no-op 了事。
    ws.close()
    return
  }

  const connection: Conn = {
    ws,
    gen,
    heartbeat: null,
    authenticated: false,
    authPromise: null,
    pendingAckProof: null,
    clientNonce: crypto.randomUUID(),
    serverNonce: null,
  }
  conn = connection
  /** 回调里反复用到的「我还是不是当前连接」判断。 */
  const alive = () => conn === connection && generation === gen

  // 握手截止：对端可能是个能完成 WS 握手但永远不会回 challenge 的服务。
  const helloTimer = setTimeout(() => {
    if (alive() && !connection.authenticated) {
      void log('error', '握手超时，未完成双向认证')
      ws.close(4000, 'hello timeout')
    }
  }, HELLO_TIMEOUT_MS)

  ws.onopen = () => {
    // 等 hub 的 challenge，不主动发任何东西。
  }

  ws.onmessage = (event: MessageEvent<string>) => {
    if (!alive()) return
    void handleMessage(connection, event.data, helloTimer)
  }

  ws.onerror = () => {
    // onerror 不带可用信息，真正的原因看随后的 onclose。
  }

  ws.onclose = (event) => {
    clearTimeout(helloTimer)
    teardown(connection)
    if (!alive()) return // 已被更新的连接取代，旧回调不得碰全局状态
    conn = null
    if (event.code === 4001 || event.code === 4002) return // hello.error / 认证失败已处理过状态

    void setState('disconnected', `code=${event.code}`)
    // 重连与否只看持久化的用户意愿，不看内存里的临时标志。
    void getSettings().then((s) => {
      if (!s.desiredConnected) return
      void log('warn', `连接断开（code=${event.code}），准备重连`)
      scheduleReconnect()
    })
  }
}

async function handleMessage(
  connection: Conn,
  raw: string,
  helloTimer: ReturnType<typeof setTimeout>,
): Promise<void> {
  const alive = () => conn === connection && connection.gen === generation
  let message: ServerMessage
  try {
    message = JSON.parse(raw) as ServerMessage
  } catch {
    await log('error', `收到无法解析的消息：${raw.slice(0, 120)}`)
    return
  }

  /* ------------------------- 认证前的消息 ------------------------- */

  if (!connection.authenticated) {
    if (message.type === 'hello.challenge') {
      connection.serverNonce = message.serverNonce
      const settings = await getSettings()
      if (!alive()) return
      const proof = await hmacHex(
        settings.pairingSecret,
        [
          message.serverNonce,
          connection.clientNonce,
          'extension',
          `ext-${connection.gen}`,
          String(PROTOCOL_VERSION),
        ].join('|'),
      )
      if (!alive()) return
      sendOn(connection, {
        type: 'hello',
        role: 'extension',
        protocolVersion: PROTOCOL_VERSION,
        clientId: `ext-${connection.gen}`,
        clientNonce: connection.clientNonce,
        proof,
        extensionVersion: chrome.runtime.getManifest().version,
        userAgent: navigator.userAgent,
      })
      return
    }
    if (message.type === 'hello.ack') {
      clearTimeout(helloTimer)
      connection.pendingAckProof = message.serverProof ?? null
      connection.authPromise = verifyAck(connection)
      const ok = await connection.authPromise
      if (!ok || !alive()) return
      connection.authenticated = true
      attempt = 0
      await setState('connected')
      if (!alive()) return
      connection.heartbeat = setInterval(
        () => sendOn(connection, { type: 'ping', ts: Date.now() }),
        HEARTBEAT_MS,
      )
      void log('info', '已连接并完成双向认证').catch(() => {})
      return
    }
    if (message.type === 'hello.error') {
      clearTimeout(helloTimer)
      const { code, message: text } = message
      await log('error', `握手被拒：${text}`)
      if (code === ErrorCode.AUTH_FAILED) {
        await setState('pairing_required', text)
      } else {
        await setState('disconnected', text)
      }
      connection.ws.close(4001, text)
      return
    }
    // 认证完成前的其他帧分两种：ack 验签窗口里的 request 先等验签结果
    //（hub 发完 ack 就可能转发合法请求，撞上窗口不该被当攻击）；
    // 连 ack 都没收到就发来的 request 才是真的可疑，直接断开。
    if (message.type === 'request' && connection.authPromise) {
      const ok = await connection.authPromise
      if (ok && conn === connection && connection.gen === generation) {
        await handleRequest(connection, message)
      }
      return
    }
    await log('error', `认证完成前收到 ${message.type}，断开连接`)
    connection.ws.close(4002, 'request before authentication')
    return
  }

  /* ------------------------- 认证后的消息 ------------------------- */

  if (message.type === 'ping') {
    sendOn(connection, { type: 'pong', ts: message.ts })
    return
  }
  if (message.type === 'pong') return
  if (message.type !== 'request') return

  await handleRequest(connection, message)
}

/** 校验 ack 里的服务端证明。独立成函数是为了让窗口期到达的 request 能等它出结果。 */
async function verifyAck(connection: Conn): Promise<boolean> {
  if (!connection.serverNonce) return false
  const settings = await getSettings()
  const expected = await hmacHex(
    settings.pairingSecret,
    ['ack', connection.serverNonce, connection.clientNonce].join('|'),
  )
  const message = connection.pendingAckProof
  if (typeof message !== 'string' || !safeEqual(message, expected)) {
    await log('error', '服务端证明无效：对端可能是冒充者')
    await setState('disconnected', '服务端认证失败')
    connection.ws.close(4002, 'bad server proof')
    return false
  }
  return true
}

async function handleRequest(connection: Conn, request: RpcRequest): Promise<void> {
  const started = Date.now()
  let response: RpcResponse
  try {
    const result = await dispatch(request.action, request.params, request.timeoutMs, request.agentId, request.deadlineAt)
    response = { type: 'response', id: request.id, ok: true, result }
    // 响应先发，日志后写——日志存储失败绝不能把成功动作吞成超时（S-01）。
    sendOn(connection, response)
    void log('info', `${request.action} 完成（${Date.now() - started}ms）`).catch(() => {})
  } catch (err) {
    const error = toRpcError(err)
    response = { type: 'response', id: request.id, ok: false, error }
    sendOn(connection, response)
    void log('error', `${request.action} 失败：${error.code} ${error.message}`).catch(() => {})
  }
}

/** 手动断开：持久化「不想连」，并使进行中的 connect 失效。 */
export async function disconnect(): Promise<void> {
  generation += 1
  // 让进行中的 connect 失去意义，且不把它的 promise 留给下一次 connect 复用。
  connectPromise = null
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  attempt = 0
  await setSettings({ desiredConnected: false })
  if (conn) {
    teardown(conn)
    conn.ws.close(1000, 'client requested')
    conn = null
  }
  await setState('disconnected', '已手动断开')
  await log('info', '已手动断开连接')
}

/** 手动连接：恢复「想连」并立即发起。 */
export async function connectByUser(): Promise<void> {
  await setSettings({ desiredConnected: true })
  await connect()
}
