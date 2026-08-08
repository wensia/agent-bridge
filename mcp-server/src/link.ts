import { WebSocket } from 'ws'
import { randomUUID } from 'node:crypto'
import { ErrorCode, HELLO_TIMEOUT_MS, PROTOCOL_VERSION, WRITE_ACTION_NAMES } from '../../shared/protocol.ts'
import type { ActionName, ActionParams, ActionResult, RpcError } from '../../shared/protocol.ts'
import type { Backend } from './backend.ts'
import { BridgeError } from './errors.ts'
import { clientProofMessage, hmacHex, secretEquals, serverProofMessage } from './auth.ts'

/**
 * AgentLink：本进程没抢到端口时，作为客户端接入已在运行的 hub。
 * 调用原样转发；hub 挂了会触发 onDead，由上层决定是否尝试接管端口。
 *
 * v3 握手是双向证明：hub 的 challenge 决定客户端证明的输入，
 * 客户端也必须先验证 ack 里的 serverProof 才算连上——
 * 抢注端口的假 hub 造不出合法 ack，最多造成拒绝服务。
 */
export class AgentLink implements Backend {
  private ws: WebSocket | null = null
  private pending = new Map<
    string,
    { action: string; resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >()
  /** 主动 stop 后置位，避免把正常关闭当成 hub 崩溃去触发接管。 */
  private stopped = false

  onDead?: () => void

  private url: string
  private secret: string
  private clientId: string

  constructor(url: string, secret: string, clientId: string) {
    this.url = url
    this.secret = secret
    this.clientId = clientId
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.acknowledged
  }

  private acknowledged = false

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false
      const ws = new WebSocket(this.url)
      this.ws = ws
      const clientNonce = randomUUID()
      let serverNonce: string | null = null
      // 连接和握手都要有截止：端口上可能是个能完成 WS 握手但不说话的其他服务。
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          ws.terminate()
          reject(new BridgeError(ErrorCode.TIMEOUT, '连接 hub 或握手超时'))
        }
      }, HELLO_TIMEOUT_MS)

      const fail = (err: Error) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(err)
        }
      }

      ws.on('open', () => {
        // 什么都不发，等 hub 的 challenge。
      })
      ws.on('error', (err) => fail(err))
      ws.on('message', (raw) => {
        let message: {
          type?: string
          id?: string
          ok?: boolean
          result?: unknown
          error?: RpcError
          ts?: number
          code?: string
          message?: string
          serverNonce?: string
          serverProof?: string
          protocolVersion?: number
        }
        try {
          message = JSON.parse(String(raw))
        } catch {
          return
        }

        if (message.type === 'hello.challenge' && typeof message.serverNonce === 'string') {
          serverNonce = message.serverNonce
          ws.send(
            JSON.stringify({
              type: 'hello',
              role: 'agent',
              protocolVersion: PROTOCOL_VERSION,
              clientId: this.clientId,
              clientNonce,
              proof: hmacHex(
                this.secret,
                clientProofMessage({
                  serverNonce,
                  clientNonce,
                  role: 'agent',
                  clientId: this.clientId,
                  protocolVersion: PROTOCOL_VERSION,
                }),
              ),
            }),
          )
          return
        }
        if (message.type === 'hello.ack') {
          // 先验服务端证明再算连上——假 hub 造不出合法的 serverProof。
          const expected = serverNonce
            ? hmacHex(this.secret, serverProofMessage(serverNonce, clientNonce))
            : ''
          if (!message.serverProof || !secretEquals(message.serverProof, expected)) {
            fail(new BridgeError(ErrorCode.AUTH_FAILED, 'hub 的服务端证明无效，可能是冒充者'))
            ws.close(4002, 'bad server proof')
            return
          }
          this.acknowledged = true
          settled = true
          clearTimeout(timer)
          console.error(`[agent-bridge] 已作为客户端接入 hub（${this.url}）`)
          resolve()
          return
        }
        if (message.type === 'hello.error') {
          fail(new BridgeError(message.code ?? ErrorCode.INTERNAL, `hub 拒绝握手：${message.message}`))
          return
        }
        if (message.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: message.ts }))
          return
        }
        if (message.type !== 'response' || !message.id) return
        const pending = this.pending.get(message.id)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pending.delete(message.id)
        if (message.ok) pending.resolve(message.result)
        else {
          const e = message.error ?? { code: ErrorCode.INTERNAL, message: '未知错误' }
          pending.reject(new BridgeError(e.code, e.message, e.detail))
        }
      })
      ws.on('close', () => {
        this.acknowledged = false
        this.ws = null
        if (!settled) {
          fail(new BridgeError(ErrorCode.NOT_CONNECTED, '连接在握手完成前被关闭'))
          return
        }
        // 写动作可能已经由 hub 发出，报 NOT_CONNECTED 会诱导盲目重试。
        this.failAll((action) =>
          WRITE_ACTION_NAMES.has(action)
            ? new BridgeError(
                ErrorCode.OUTCOME_UNKNOWN,
                `动作 ${action} 在 hub 断开时结果未知。先核对页面状态，不要直接重试`,
              )
            : new BridgeError(ErrorCode.NOT_CONNECTED, 'agent-bridge hub 进程已退出，正在等待接管'),
        )
        if (!this.stopped) this.onDead?.()
      })
    })
  }

  private failAll(makeError: (action: string) => BridgeError): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(makeError(pending.action))
    }
    this.pending.clear()
  }

  async call<A extends ActionName>(
    action: A,
    params: ActionParams[A],
    timeoutMs = 20_000,
  ): Promise<ActionResult[A]> {
    if (!this.connected || !this.ws) {
      throw new BridgeError(ErrorCode.NOT_CONNECTED, '尚未连接到 agent-bridge hub，可能正在接管切换中，稍后重试')
    }
    const id = randomUUID()
    const ws = this.ws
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
      this.pending.set(id, { action, resolve: resolve as (v: unknown) => void, reject, timer })
      ws.send(JSON.stringify({ type: 'request', id, action, params, timeoutMs, deadlineAt: Date.now() + timeoutMs }))
    })
  }

  stop(): void {
    this.stopped = true
    this.failAll(() => new BridgeError(ErrorCode.NOT_CONNECTED, '客户端正在关闭'))
    this.ws?.close(1000, 'client shutdown')
    this.ws = null
  }
}
