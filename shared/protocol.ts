/**
 * Agent Bridge 线协议。
 *
 * 链路：Agent -> MCP server (stdio) -> WebSocket -> 扩展 background -> 页面。
 * 本文件同时被扩展与 mcp-server 引用，是两侧唯一的契约来源，改动需两边同步。
 */

export const PROTOCOL_VERSION = 3

/** 扩展主动连接 MCP server 的默认地址；MV3 扩展无法监听端口，只能做客户端。 */
export const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:8767'

/** 握手未完成前允许的等待时间，超时由 hub 断开。 */
export const HELLO_TIMEOUT_MS = 5_000

/**
 * 写动作清单（三处共用：hub 断线时的错误语义、扩展的串行化、超时归一）。
 * 这些动作一旦发出，超时不代表没执行——必须报 OUTCOME_UNKNOWN。
 */
export const WRITE_ACTION_NAMES: ReadonlySet<string> = new Set([
  'tabs.ensure',
  'tabs.reload',
  'tabs.cleanup',
  'chat.new',
  'chat.send',
  'chat.attach',
  'page.click',
])

/* -------------------------------------------------------------------------- */
/* 错误                                                                        */
/* -------------------------------------------------------------------------- */

export const ErrorCode = {
  /** 没有扩展连到 MCP server，通常是浏览器没开或插件没装。 */
  NOT_CONNECTED: 'NOT_CONNECTED',
  /** 找不到可操作的标签页。 */
  NO_TAB: 'NO_TAB',
  /** 标签页存在但 content script 没响应，一般是页面还没加载完或需要刷新。 */
  TAB_NOT_READY: 'TAB_NOT_READY',
  /** 页面结构里找不到目标元素，多半是 ChatGPT 改版。 */
  ELEMENT_NOT_FOUND: 'ELEMENT_NOT_FOUND',
  /** 需要人工介入：登录态失效、账号选择、验证码、2FA。 */
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  /** 上一轮回复还在生成中，此时不能发新消息。 */
  BUSY: 'BUSY',
  /** 操作超时。 */
  TIMEOUT: 'TIMEOUT',
  /** 未知动作名。 */
  UNSUPPORTED_ACTION: 'UNSUPPORTED_ACTION',
  /** 参数不合法。 */
  BAD_PARAMS: 'BAD_PARAMS',
  /** 其他内部错误。 */
  INTERNAL: 'INTERNAL',
  /**
   * 动作可能已执行也可能未执行（如响应发出前连接断开）。
   * 收到这个错误时禁止盲目重试——先核对页面状态再决定。
   */
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
  /** 握手鉴权失败：配对码缺失或错误。 */
  AUTH_FAILED: 'AUTH_FAILED',
  /** 协议版本不兼容。 */
  PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',
} as const

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode]

export interface RpcError {
  code: ErrorCode
  message: string
  /** 堆栈或页面上下文，仅用于排查，不参与控制流。 */
  detail?: string
}

/* -------------------------------------------------------------------------- */
/* 信封                                                                        */
/* -------------------------------------------------------------------------- */

export interface RpcRequest<A extends ActionName = ActionName> {
  type: 'request'
  id: string
  action: A
  params: ActionParams[A]
  /** 单次动作的上限，超时由 MCP server 侧裁决。 */
  timeoutMs?: number
  /**
   * 端到端绝对截止时间（Unix ms）。由调用入口生成一次，hub 原样转发，
   * 扩展直接使用——相对 timeoutMs 每层重新计时会让「超时后动作才执行」
   * 死灰复燃（第六轮复验 2.3）。
   */
  deadlineAt?: number
  /**
   * 调用方身份，由 hub 在转发时盖章（agent 客户端的 clientId，本地调用为 'hub'）。
   * 扩展用它隔离每个 agent 的「最近标签页」——全局共享时，一个 agent 的任务会
   * 被路由进另一个 agent 的会话（真实发生过：外部任务被发进了别人的审查对话）。
   */
  agentId?: string
}

export interface RpcResponse<A extends ActionName = ActionName> {
  type: 'response'
  id: string
  ok: boolean
  result?: ActionResult[A]
  error?: RpcError
}

/**
 * v3 握手是双向 challenge-response，配对码永不上链：
 *
 * 1. hub 在连接建立时主动发 hello.challenge（随机 serverNonce）
 * 2. 客户端回 hello：显式 role + clientNonce + HMAC 证明
 *    proof = HMAC(secret, serverNonce|clientNonce|role|clientId|protocolVersion)
 * 3. hub 校验后回 hello.ack，附带 serverProof = HMAC(secret, ack|serverNonce|clientNonce)
 * 4. 客户端验证 serverProof 后才进入已认证状态
 *
 * 抢注端口的恶意进程拿不到 secret 也就造不出合法的 challenge 响应和 ack——
 * 它最多造成拒绝服务，不能窃取配对码，也不能驱动扩展。
 */
export interface HelloChallengeMessage {
  type: 'hello.challenge'
  serverNonce: string
  protocolVersion: number
}

export interface HelloMessage {
  type: 'hello'
  role: 'extension' | 'agent'
  protocolVersion: number
  clientId: string
  clientNonce: string
  /** HMAC-SHA256(secret, serverNonce|clientNonce|role|clientId|protocolVersion)，hex。 */
  proof: string
  /** 扩展自报版本；agent 客户端为空。 */
  extensionVersion?: string
  userAgent?: string
}

/** hub 对合法 hello 的确认；客户端校验 serverProof 后才算真正连上。 */
export interface HelloAckMessage {
  type: 'hello.ack'
  protocolVersion: number
  connectionId: string
  /** HMAC-SHA256(secret, ack|serverNonce|clientNonce)，hex。 */
  serverProof: string
}

/** hub 对非法 hello 的拒绝，随后会关闭连接。 */
export interface HelloErrorMessage {
  type: 'hello.error'
  code: ErrorCode
  message: string
}

/** 双向心跳。MV3 service worker 空闲 30s 会被回收，靠它续命。 */
export interface PingMessage {
  type: 'ping'
  ts: number
}

export interface PongMessage {
  type: 'pong'
  ts: number
}

export type ClientMessage = RpcResponse | HelloMessage | PingMessage | PongMessage
export type ServerMessage = RpcRequest | PingMessage | PongMessage | HelloChallengeMessage | HelloAckMessage | HelloErrorMessage

/* -------------------------------------------------------------------------- */
/* 动作                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 全部动作都是瞬时的 —— 「等回复生成完」这类长等待由 MCP server 轮询 chat.status 编排，
 * 不做成一个长阻塞 RPC。ChatGPT Pro 的深度推理可能跑几十分钟，
 * 而 MV3 service worker 撑不住那么长的单次请求。
 */
export const ActionName = {
  SESSION_STATUS: 'session.status',
  TABS_ENSURE: 'tabs.ensure',
  TABS_RELOAD: 'tabs.reload',
  TABS_CLEANUP: 'tabs.cleanup',
  CHAT_NEW: 'chat.new',
  CHAT_SEND: 'chat.send',
  CHAT_ATTACH: 'chat.attach',
  CHAT_STATUS: 'chat.status',
  CHAT_LAST_MESSAGE: 'chat.lastMessage',
  CHAT_LINK: 'chat.link',
  PAGE_TEXT: 'page.text',
  PAGE_CLICK: 'page.click',
  PAGE_QUERY: 'page.query',
} as const

export type ActionName = (typeof ActionName)[keyof typeof ActionName]

export interface TabInfo {
  tabId: number
  url: string
  title: string
  active: boolean
}

/** 页面当前所处的状态，决定 agent 下一步该等待、该发送，还是该叫人。 */
export const ChatState = {
  /** 空闲，可以发新消息。 */
  IDLE: 'idle',
  /** 正在流式输出回复。 */
  GENERATING: 'generating',
  /** 需要人工处理登录/验证码。 */
  LOGIN_REQUIRED: 'login_required',
  /** 页面还没就绪（加载中、路由切换中）。 */
  LOADING: 'loading',
  /** 认不出来，通常意味着页面改版，需要更新选择器。 */
  UNKNOWN: 'unknown',
} as const

export type ChatState = (typeof ChatState)[keyof typeof ChatState]

/** 所有作用于页面的动作都可省略 tabId，缺省时由 background 选中最近使用的 ChatGPT 标签页。 */
interface TabScoped {
  tabId?: number
  /**
   * 会话身份：完整 URL（https://chatgpt.com/c/<id>）或裸 id。
   * 比 tabId 更稳——标签页会被关掉或导航走，会话 URL 是持久的；
   * 找不到已打开的标签页时会自动用它新开一个。多 agent 场景应按任务携带。
   */
  conversation?: string
}

export interface AttachmentPayload {
  name: string
  mimeType: string
  /** 文件内容的 base64。ZIP 源码包走这里，MCP server 侧限制体积。 */
  base64: string
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  /** 已还原为 Markdown 的正文，代码块保留围栏。 */
  text: string
  /** 正文里的代码块，方便 agent 直接取补丁而不必二次解析。 */
  codeBlocks: Array<{ lang: string; code: string }>
  /** 回复是否已完整结束；生成中读到的内容是截断的。 */
  complete: boolean
}

export interface ActionParams {
  'session.status': Record<string, never>
  'tabs.ensure': {
    /** 指定要打开的会话地址；缺省打开新会话页。 */
    url?: string
    /** 复用已有标签页而不是新开，默认 true。 */
    reuse?: boolean
    /** 是否把标签页切到前台。后台标签页会被节流，长任务建议保持前台。 */
    focus?: boolean
  }
  'chat.new': TabScoped
  /**
   * 重载标签页。唯一的自愈手段：扩展重载/更新后，旧页面里的 content script
   * 变成僵尸（不报错也不响应，只能等超时），只有刷新页面能救。
   */
  'tabs.reload': TabScoped
  /** 整理 Agent Bridge 分组：关闭没用过的空白页、同会话去重。 */
  'tabs.cleanup': Record<string, never>
  'chat.send': TabScoped & {
    text: string
    /** false 则只填入输入框不发送，便于人工过目后手动发。默认 true。 */
    submit?: boolean
    /**
     * 幂等键：调用方生成，重试时原样携带。页面侧对已完成的 operationId
     * 直接返回上次结果，不会重复发送——连接断开后的安全重试就靠它。
     */
    operationId?: string
    /**
     * 仅在调用方已核对页面、确认消息没发出去之后使用：
     * 清除该 operationId 的 unknown 状态并允许真正重试。
     */
    retryConfirmed?: boolean
  }
  'chat.attach': TabScoped & { files: AttachmentPayload[] }
  /**
   * probeOnly：只探活并回报当前 URL，跳过「把虚拟化列表滚到最新」那一步。
   * 会话定位只需要判断「这个页面还活着吗、还是那个会话吗」，不需要最新一轮渲染出来；
   * 不跳过的话，一次工具调用会把同一段昂贵的渲染推进做两遍，预算直接减半。
   * 注意：probeOnly 的 state / messageCount 可能是滚动前的旧值，不要用于判定完成。
   */
  'chat.status': TabScoped & { probeOnly?: boolean }
  'chat.lastMessage': TabScoped
  'chat.link': TabScoped
  'page.text': TabScoped & { selector?: string; maxChars?: number }
  'page.click': TabScoped & { selector: string }
  /** 探查 DOM 结构，用于在选择器未知时先看清页面（例如模型切换菜单这类会改版的控件）。 */
  'page.query': TabScoped & { selector: string; limit?: number }
}

export interface ActionResult {
  'session.status': {
    tabs: TabInfo[]
    extensionVersion: string
  }
  'tabs.ensure': TabInfo
  'chat.new': TabInfo
  'tabs.reload': TabInfo
  'tabs.cleanup': {
    closedBlank: number
    closedDuplicate: number
    /** 关闭请求已发出但结果未确认的页面数量，不计入已关闭数量。 */
    unknownClosures?: number
    kept: TabInfo[]
    /** 因正在执行动作而被跳过的标签页。 */
    skippedBusy: number
    /**
     * 预算耗尽、剩余页面未处理。整理是不可逆的部分执行动作，
     * 已经关掉的页面不能因为后半程超时就被报成「整个动作失败」。
     */
    timedOut?: boolean
  }
  'chat.send': {
    submitted: boolean
    /** 实际写进输入框的字符数，用于核对长 prompt 没被截断。 */
    chars: number
    /** 回显幂等键，调用方凭它判断「这次是不是重试命中了缓存」。 */
    operationId?: string
    /** true 表示本次是重试，消息此前已经成功发出过。 */
    deduplicated?: boolean
  }
  'chat.attach': {
    /** 已确认出现在页面上的附件名。 */
    attached: string[]
  }
  'chat.status': {
    state: ChatState
    /** 会话内的消息条数，可用来判断新回复是否已经产生。 */
    messageCount: number
    url: string
    /**
     * 页面自报的故障。DOM 只是渲染结果，网络层才是事实来源——
     * 页面顶部弹红色横幅、停止按钮却仍留在 DOM 里时，光看 DOM 会一直判成 generating。
     * 缺省不带这个字段表示「没观测到异常」。
     */
    trouble?: {
      /** 页面弹出的错误横幅原文（截断）。不代表生成失败，可能只是旁路接口报错。 */
      banner?: string
      /** ChatGPT 后端请求失败。fatal 表示失败的是承载本轮回复的流式接口。 */
      network?: {
        path: string
        /** HTTP 状态码；0 表示请求层直接失败（断网、被拦截）。 */
        status: number
        detail: string
        at: number
        fatal: boolean
      }
    }
  }
  'chat.lastMessage': ChatMessage & { messageCount: number }
  'chat.link': {
    url: string
    /** 会话 id，即 /c/<id>；新会话尚未落库时为 null。 */
    conversationId: string | null
  }
  'page.text': { text: string; truncated: boolean }
  'page.click': { clicked: boolean }
  'page.query': {
    count: number
    elements: Array<{
      tag: string
      text: string
      id?: string
      testId?: string
      ariaLabel?: string
      className?: string
      /** 可直接回喂给 page.click 的选择器。 */
      selector: string
    }>
  }
}

/* -------------------------------------------------------------------------- */
/* background <-> content script 内部消息                                      */
/* -------------------------------------------------------------------------- */

/** 转发给 content script 的动作请求，与线协议同构但不带超时。 */
export interface ContentRequest {
  __agentBridge: true
  action: ActionName
  params: unknown
  /**
   * 端到端绝对截止：background 调用 sendMessage 只代表消息交给 Chrome 调度，
   * content 在执行副作用前必须自己再验一次（第八轮复验 2.2）。
   */
  deadlineAt?: number
}

export interface ContentResponse {
  ok: boolean
  result?: unknown
  error?: RpcError
}

export function isContentRequest(value: unknown): value is ContentRequest {
  return typeof value === 'object' && value !== null && '__agentBridge' in value
}

export function rpcError(code: ErrorCode, message: string, detail?: string): RpcError {
  return detail === undefined ? { code, message } : { code, message, detail }
}
