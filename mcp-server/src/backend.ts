import type { ActionName, ActionParams, ActionResult } from '../../shared/protocol.ts'

/**
 * 工具层的统一后端接口。两个实现：
 * - Hub：本进程抢到了端口，直接持有扩展的 WebSocket 连接
 * - AgentLink：别的会话的进程已经是 hub，本进程作为客户端转发调用
 * 工具层不关心当前是哪种角色。
 */
export interface Backend {
  /** 此刻能否处理调用（hub：扩展在线；link：与 hub 的连接在线）。 */
  readonly connected: boolean
  call<A extends ActionName>(
    action: A,
    params: ActionParams[A],
    timeoutMs?: number,
  ): Promise<ActionResult[A]>
  stop(): Promise<void> | void
}
