import { ErrorCode } from './protocol'
import type { RpcError } from './protocol'

/** 带错误码的异常，抛到 RPC 边界时会被原样转成 RpcError 回给 agent。 */
export class BridgeError extends Error {
  code: ErrorCode
  detail?: string

  constructor(code: ErrorCode, message: string, detail?: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.detail = detail
  }

  toRpcError(): RpcError {
    return this.detail === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, detail: this.detail }
  }
}

/** 把任意抛出物归一成 RpcError；非 BridgeError 一律算内部错误并保留堆栈。 */
export function toRpcError(err: unknown): RpcError {
  if (err instanceof BridgeError) return err.toRpcError()
  if (err instanceof Error) {
    return { code: ErrorCode.INTERNAL, message: err.message, detail: err.stack }
  }
  return { code: ErrorCode.INTERNAL, message: String(err) }
}
