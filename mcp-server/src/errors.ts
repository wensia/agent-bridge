/** 带错误码的异常，guard 会把它翻译成 agent 能据此决策的提示。 */
export class BridgeError extends Error {
  code: string
  detail?: string

  constructor(code: string, message: string, detail?: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.detail = detail
  }
}
