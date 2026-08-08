import { ActionName, ChatState, ErrorCode, isContentRequest } from '../shared/protocol'
import type { ActionParams, ActionResult, ContentResponse } from '../shared/protocol'
import { BridgeError, toRpcError } from '../shared/errors'
import { SELECTORS, isVisible, queryAllFirst, queryFirst } from './selectors'
import { serializeMessage } from './serialize'
import { detectState as computeState, isGenerating } from './state'

/**
 * 幂等安装哨兵（S-07）：manifest 声明式注入和 background 的补注入可能竞态，
 * 没有它同一页面会出现两个 listener，一次动作被执行两遍。
 *
 * 这里存的是 listener 本身而不是一个布尔标志。原因（实测踩到）：`Symbol.for` 用的是
 * 跨上下文的全局符号注册表，扩展重载后页面的 isolated world 里那个标志仍然是 true，
 * 而它对应的 listener 已经随旧扩展上下文失效。存布尔值的话，补注入进来的新脚本会
 * 认为"已经装过了"而直接跳过注册——`executeScript` 成功返回，页面却永远不应答，
 * 只能等超时，且刷新页面之前无法自愈。
 *
 * 改成"先摘掉上一个、再装新的"：既保证任何时刻只有一个 listener，也保证补注入
 * 总能真正接管。
 */
const INSTALL_KEY = Symbol.for('agent-bridge.content.installed')
type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0]
const globalSlot = window as unknown as Record<symbol, MessageListener | undefined>

const previous = globalSlot[INSTALL_KEY]
if (typeof previous === 'function') {
  // 同一上下文里的重复注入：摘掉旧的，避免一次动作被执行两遍。
  // 旧上下文已失效时这一步是 no-op（Chrome 已自行清理），不影响下面的注册。
  try {
    chrome.runtime.onMessage.removeListener(previous)
  } catch {
    // 上下文失效时 removeListener 会抛，忽略即可。
  }
}

const listener: MessageListener = (message: unknown, _sender, sendResponse) => {
  if (!isContentRequest(message)) return false
  void handle(message.action, message.params, message.deadlineAt).then(sendResponse)
  // 返回 true 让 Chrome 保持通道等待异步结果。
  return true
}
chrome.runtime.onMessage.addListener(listener)
globalSlot[INSTALL_KEY] = listener

async function handle(action: ActionName, params: unknown, deadlineAt?: number): Promise<ContentResponse> {
  try {
    // 消息到达不代表该执行：background 调度后 deadline 可能已过。
    if (deadlineAt !== undefined && Date.now() > deadlineAt) {
      throw new BridgeError(ErrorCode.TIMEOUT, `动作 ${action} 到达页面时已超过 deadline，未执行`)
    }
    switch (action) {
      case ActionName.CHAT_SEND:
        return { ok: true, result: await chatSend(params as ActionParams['chat.send'], deadlineAt) }
      case ActionName.CHAT_ATTACH:
        return { ok: true, result: await chatAttach(params as ActionParams['chat.attach'], deadlineAt) }
      case ActionName.CHAT_STATUS:
        // 探活不需要推进渲染——调用方只看 url 判断这页还是不是那个会话。
        if ((params as ActionParams['chat.status']).probeOnly !== true) {
          await ensureLatestRendered(deadlineAt)
        }
        return { ok: true, result: chatStatus() }
      case ActionName.CHAT_LAST_MESSAGE:
        await ensureLatestRendered(deadlineAt)
        return { ok: true, result: chatLastMessage() }
      case ActionName.CHAT_LINK:
        return { ok: true, result: chatLink() }
      default:
        throw new BridgeError(ErrorCode.UNSUPPORTED_ACTION, `页面不处理动作：${action}`)
    }
  } catch (err) {
    return { ok: false, error: toRpcError(err) }
  }
}

/* -------------------------------------------------------------------------- */
/* 状态                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * ChatGPT 对长会话做虚拟化：只有可视区附近的轮次在 DOM 里。
 * 直接查"最后一条"可能拿到的是几轮之前的旧消息（真实踩过：刷新后页面停在顶部，
 * DOM 里只有最早的两条，新回复的完成判定全部失效）。
 * 做法：反复把当前最后一条滚进视口，触发后续轮次渲染，直到消息数稳定。
 */
/** 滚动推进的自有时间上限。超出就带着当前 DOM 继续——读到略旧的内容也远好过整个动作超时。 */
const RENDER_SETTLE_BUDGET_MS = 3_000

async function ensureLatestRendered(deadlineAt?: number): Promise<void> {
  let lastFingerprint = ''
  let stable = 0
  // 长会话里这个循环是最贵的一步，必须留出足够时间给真正的读取和序列化。
  let softDeadline = Date.now() + RENDER_SETTLE_BUDGET_MS
  if (deadlineAt !== undefined) softDeadline = Math.min(softDeadline, deadlineAt - 1_500)
  for (let i = 0; i < 25 && stable < 2; i += 1) {
    const messages = queryAllFirst(SELECTORS.turn)
    const last = messages[messages.length - 1]
    if (last) last.scrollIntoView({ block: 'end' })
    await tick(250)
    // 只看条数会被固定大小的虚拟化窗口骗到：每滚一次换入新一轮、换出最早一轮，
    // 条数始终不变，于是「已经滚到底」被提前判定，读到的还是中间某一轮。
    // 指纹用 scrollHeight 而不是末条正文：窗口一滑动它就变，而且不用把几万字的
    // textContent 反复拼出来（实测那样会让这个循环本身吃光整个预算）。
    const current = queryAllFirst(SELECTORS.turn)
    const fingerprint = `${current.length}|${document.documentElement.scrollHeight}`
    if (fingerprint === lastFingerprint) stable += 1
    else stable = 0
    lastFingerprint = fingerprint
    if (Date.now() >= softDeadline) return
  }
}

/* ------------------------- 网络层故障（来自 MAIN world） ------------------------- */

interface NetFailure {
  path: string
  status: number
  statusText: string
  at: number
  fatal: boolean
}

/** 只保留最近一次；诊断用不着历史，留着反而是内存负担。 */
let lastNetFailure: NetFailure | null = null
/** 本轮发送之后才发生的流式接口失败，才能说明「这一轮死了」。 */
let streamFailedSince = 0

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window || event.origin !== location.origin) return
  const data = event.data as { __agentBridgeNetwatch?: boolean; failure?: NetFailure } | null
  if (!data?.__agentBridgeNetwatch || !data.failure) return
  lastNetFailure = data.failure
  if (data.failure.fatal) streamFailedSince = data.failure.at
})

/** 发送成功时调用：在此之前的流式失败属于上一轮，不能算到这一轮头上。 */
function resetStreamFailure(): void {
  streamFailedSince = 0
  lastNetFailure = null
}

function currentTurnStreamFailed(): boolean {
  return streamFailedSince > 0
}

/** 页面自己弹的错误横幅。只作诊断回报，不参与「是否还在生成」的判定。 */
function visibleErrorBanner(): string | undefined {
  for (const el of queryAllFirst(SELECTORS.errorBanner)) {
    // role="alert" 也会命中无障碍播报区（实测 #aria-notify-live-region-assertive）。
    // 那里的文本是给读屏软件的，不是页面弹给用户的错误横幅，混进来只会制造噪音。
    if (el.classList.contains('sr-only') || el.hasAttribute('aria-live')) continue
    if (!isVisible(el)) continue
    const text = normalize(el.innerText ?? el.textContent ?? '')
    if (text) return text.slice(0, 300)
  }
  return undefined
}

function chatStatus(): ActionResult['chat.status'] {
  const banner = visibleErrorBanner()
  const failure = lastNetFailure
  return {
    state: detectState(),
    messageCount: queryAllFirst(SELECTORS.turn).length,
    url: location.href,
    ...(banner === undefined && failure === null
      ? {}
      : {
          trouble: {
            ...(banner === undefined ? {} : { banner }),
            ...(failure === null
              ? {}
              : {
                  network: {
                    path: failure.path,
                    status: failure.status,
                    detail: failure.statusText,
                    at: failure.at,
                    // 只有承载本轮回复的流式接口失败才是致命的；
                    // 订阅信息之类的旁路接口失败看着吓人，其实和生成无关。
                    fatal: failure.fatal,
                  },
                }),
          },
        }),
  }
}

function detectState(): ChatState {
  return computeState(location.pathname, document.readyState, currentTurnStreamFailed())
}

function expectedConversationId(input: string | undefined): string | null {
  if (!input) return null
  const fromUrl = input.match(/\/c\/([0-9a-zA-Z-]+)/)
  if (fromUrl) return fromUrl[1]
  return /^[0-9a-zA-Z-]{8,}$/.test(input.trim()) ? input.trim() : null
}

function assertConversationMatches(input: string | undefined, what: string): void {
  const expected = expectedConversationId(input)
  if (!expected) return
  const actual = location.pathname.match(/\/c\/([0-9a-zA-Z-]+)/)?.[1] ?? null
  if (actual !== expected) {
    throw new BridgeError(
      ErrorCode.NO_TAB,
      `页面已切换到其他会话，${what}未执行`,
    )
  }
}

function chatLink(): ActionResult['chat.link'] {
  const match = location.pathname.match(/\/c\/([0-9a-fA-F-]+)/)
  return { url: location.href, conversationId: match?.[1] ?? null }
}

function chatLastMessage(): ActionResult['chat.lastMessage'] {
  const messages = queryAllFirst(SELECTORS.assistantMessage)
  if (messages.length === 0) {
    throw new BridgeError(ErrorCode.ELEMENT_NOT_FOUND, '会话里还没有助手回复')
  }
  const last = messages[messages.length - 1]
  const body = findWithin(last, SELECTORS.markdownBody) ?? last
  const { text, codeBlocks } = serializeMessage(body)
  return {
    role: 'assistant',
    text,
    codeBlocks,
    complete: !isGenerating(),
    messageCount: queryAllFirst(SELECTORS.turn).length,
  }
}

function findWithin<T extends Element>(root: Element, candidates: readonly string[]): T | null {
  for (const selector of candidates) {
    const el = root.querySelector<T>(selector)
    if (el) return el
  }
  return null
}

/* -------------------------------------------------------------------------- */
/* 发送                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 发送幂等：operationId 的状态机。
 *
 * - succeeded：返回首次结果，不重复发送
 * - started：等待同一个进行中的 Promise
 * - failed（副作用发生前的失败，如 BUSY/BAD_PARAMS）：允许重试
 * - unknown（副作用可能已发生）：拒绝重试，原样返回 OUTCOME_UNKNOWN——
 *   调用方必须先核对页面；这就是「安全重试」和「重复发送」的分界线（S-01.4）
 *
 * 同时绑定 payload：同一个 operationId 携带不同文本属于调用方错误，必须拒绝，
 * 否则会静默返回旧结果。
 */
interface TurnBaseline {
  /** 发送前页面上的用户消息数。 */
  count: number
  /** 发送前最后一条用户消息的规范化文本。 */
  lastText: string
  /** 最后几条用户消息的序列指纹——虚拟化窗口滑动时数量不变但序列会变。 */
  sequenceHash: string
}

interface OpExtras {
  baseline: TurnBaseline | null
  /**
   * 正面证据：发送失败时输入框的规范化全文。
   * 只有它和原 payload 完全一致、且重试时复核不变，才算「确定没发出去」——
   * 「非空」不够：草稿残留、手工新输入都会误判（第九轮复验）。
   */
  composerTextAfterFailure: string | null
}

/** 幂等键绑定的调用意图。text 之外还必须含 submit——「只填草稿」和「填了就发」不是同一个动作。 */
interface OpIntent {
  text: string
  submit: boolean
}

type SendOp =
  | ({ status: 'started'; promise: Promise<ActionResult['chat.send']> } & OpIntent & OpExtras)
  | ({ status: 'succeeded'; result: ActionResult['chat.send'] } & OpIntent & OpExtras)
  | ({ status: 'failed' } & OpIntent & OpExtras)
  | ({ status: 'unknown'; error: BridgeError } & OpIntent & OpExtras)

const sendOps = new Map<string, SendOp>()
const SEND_OPS_LIMIT = 20

async function chatSend(params: ActionParams['chat.send'], deadlineAt?: number): Promise<ActionResult['chat.send']> {
  // 线协议层也要强制契约，不能只靠 MCP 工具层挡（第五轮复验 3.3）。
  if (params.retryConfirmed && !params.operationId) {
    throw new BridgeError(ErrorCode.BAD_PARAMS, 'retryConfirmed 必须搭配 operationId')
  }
  const opId = params.operationId
  if (!opId) return doChatSend(params, undefined, deadlineAt)
  const submit = params.submit !== false

  const existing = sendOps.get(opId)
  if (existing) {
    if (existing.text !== params.text) {
      throw new BridgeError(ErrorCode.BAD_PARAMS, `operationId ${opId} 已被不同的文本占用，禁止复用`)
    }
    if (existing.submit !== submit) {
      // 否则「先 submit:false 填草稿、再 submit:true 发送」会静默命中缓存，消息永远发不出去。
      throw new BridgeError(
        ErrorCode.BAD_PARAMS,
        `operationId ${opId} 已按 submit=${existing.submit} 使用过，不能改成 submit=${submit}；发送请换一个 operation_id`,
      )
    }
    switch (existing.status) {
      case 'succeeded':
        return { ...existing.result, deduplicated: true }
      case 'started':
        return existing.promise
      case 'unknown':
        if (params.retryConfirmed === true) {
          // 不靠调用方的判断下结论：用发送前的 turn 基线核对——只有「基线之后
          // 没有任何新用户消息」才算确定未发送；出现了不匹配的新 turn 说明
          // 期间有别的消息进来，无法证明原 payload 没发出去，维持 unknown
          //（第六轮复验：只看最后一条用户消息会被后续消息 Q 误导重发 P）。
          const verdict = await verifyPayloadAgainstBaseline(params.text, existing.baseline, existing.composerTextAfterFailure)
          if (verdict === 'sent') {
            const result: ActionResult['chat.send'] = {
              submitted: true,
              chars: params.text.length,
              operationId: opId,
              deduplicated: true,
            }
            sendOps.set(opId, { status: 'succeeded', result, text: params.text, submit, baseline: existing.baseline, composerTextAfterFailure: null })
            return result
          }
          if (verdict !== 'not_sent') {
            throw existing.error
          }
          sendOps.delete(opId)
          break
        }
        throw existing.error
      case 'failed':
        // 副作用确定没发生过，允许真正重试。
        break
    }
  }

  const op: SendOp = { status: 'started', promise: Promise.resolve() as never, text: params.text, submit, baseline: null, composerTextAfterFailure: null }
  const promise = doChatSend(params, op, deadlineAt)
  op.promise = promise
  sendOps.set(opId, op)
  if (sendOps.size > SEND_OPS_LIMIT) {
    sendOps.delete(sendOps.keys().next().value!)
  }

  try {
    const result = await promise
    sendOps.set(opId, { status: 'succeeded', result, text: params.text, submit, baseline: op.baseline, composerTextAfterFailure: op.composerTextAfterFailure })
    return result
  } catch (err) {
    const error = err instanceof BridgeError ? err : new BridgeError(ErrorCode.INTERNAL, String(err))
    // 只有 OUTCOME_UNKNOWN 意味着副作用可能已发生；其余失败都在点击发送之前。
    sendOps.set(
      opId,
      error.code === ErrorCode.OUTCOME_UNKNOWN
        ? { status: 'unknown', error, text: params.text, submit, baseline: op.baseline, composerTextAfterFailure: op.composerTextAfterFailure }
        : { status: 'failed', text: params.text, submit, baseline: op.baseline, composerTextAfterFailure: op.composerTextAfterFailure },
    )
    throw error
  }
}

/**
 * 用发送前的 turn 基线核对 payload 是否真的发出去了。
 * - sent：基线之后的新增用户消息里找到了 payload
 * - not_sent：消息数没增加，且最后一条还是基线那条（确定没发出去）
 * - uncertain：DOM 不完整、基线丢失、或出现了不匹配的新 turn（证明不了没发）
 */
async function verifyPayloadAgainstBaseline(
  text: string,
  baseline: TurnBaseline | null,
  composerTextAfterFailure: string | null,
): Promise<'sent' | 'not_sent' | 'uncertain'> {
  if (!baseline) return 'uncertain'
  await ensureLatestRendered()
  const turns = queryAllFirst(SELECTORS.userMessage)
  if (turns.length === 0) return 'uncertain' // DOM 没渲染出消息不能当成没发送

  const payload = normalize(text)
  const matches = (t: string) => {
    if (!t) return false
    // 双向包含头部：页面可能对长消息做截断/规范化。
    return t.includes(payload.slice(0, 80)) || payload.startsWith(t.slice(0, 80))
  }

  if (turns.length < baseline.count) return 'uncertain' // 虚拟化导致数量变少，不可信
  if (turns.length === baseline.count) {
    const tail = turns.slice(-3).map((t) => normalize(t.textContent ?? ''))
    // 数量不变时还要求序列指纹一致——固定窗口里新发一条会挤掉最旧一条，
    // 数量不变但序列已滑动（第七轮复验：同文重复发送的身份碰撞）。
    if (JSON.stringify(tail) !== baseline.sequenceHash) return 'uncertain'
    // 没有稳定 turn ID 可用（实测 ChatGPT DOM 没有 data-message-id），
    // payload 又和基线末条同文：无法区分「没发」和「发了但窗口滑回同文」。
    if (normalize(text) === baseline.lastText) return 'uncertain'
    // 「DOM 里没看到新消息」只是缺少成功证据，不是失败证据。
    // 必须：失败时输入框内容与 payload 逐字一致，且此刻复核仍未变——
    // 双重确认才算确定没发出去（第九轮复验：非空不等于完整持有）。
    if (composerTextAfterFailure === null || composerTextAfterFailure !== normalize(text)) {
      return 'uncertain'
    }
    const composer = queryFirst<HTMLElement>(SELECTORS.composer)
    const nowText = normalize(composer?.innerText ?? composer?.textContent ?? '')
    return nowText === composerTextAfterFailure ? 'not_sent' : 'uncertain'
  }
  // 有新增 turn：在基线之后的全部新 turn 里找 payload。
  for (let i = baseline.count; i < turns.length; i += 1) {
    if (matches(normalize(turns[i].textContent ?? ''))) return 'sent'
  }
  // 新增的是别人的消息，证明不了原 payload 的去向。
  return 'uncertain'
}

function normalize(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

async function doChatSend(
  params: ActionParams['chat.send'],
  op?: SendOp,
  deadlineAt?: number,
): Promise<ActionResult['chat.send']> {
  if (typeof params.text !== 'string' || params.text.length === 0) {
    throw new BridgeError(ErrorCode.BAD_PARAMS, 'chat.send 需要非空的 text')
  }
  assertConversationMatches(params.conversation, '消息写入')

  // 在任何写入之前捕获用户消息基线——恢复核对就靠它区分「原消息发没发出去」。
  // 先滚到最新再捕获：虚拟化窗口里基数可能不在最新位置（第七轮复验）。
  if (op) {
    await ensureLatestRendered(deadlineAt)
    const turns = queryAllFirst(SELECTORS.userMessage)
    const tail = turns.slice(-3).map((t) => normalize(t.textContent ?? ''))
    op.baseline = {
      count: turns.length,
      lastText: tail[tail.length - 1] ?? '',
      sequenceHash: JSON.stringify(tail),
    }
  }

  assertConversationMatches(params.conversation, '消息写入')
  const state = detectState()
  if (state === ChatState.LOGIN_REQUIRED) {
    throw new BridgeError(ErrorCode.LOGIN_REQUIRED, 'ChatGPT 需要登录或人工验证，请人工处理后重试')
  }
  if (state === ChatState.GENERATING) {
    throw new BridgeError(ErrorCode.BUSY, '上一条回复还在生成中，等它结束再发')
  }
  if (state !== ChatState.IDLE) {
    throw new BridgeError(ErrorCode.TAB_NOT_READY, `页面状态 ${state}，不具备发送条件，刷新后重试`)
  }

  const composer = queryFirst<HTMLElement>(SELECTORS.composer)
  if (!composer) {
    throw new BridgeError(ErrorCode.ELEMENT_NOT_FOUND, '找不到 ChatGPT 输入框，页面可能改版了')
  }
  if (deadlineAt !== undefined && Date.now() > deadlineAt) {
    throw new BridgeError(ErrorCode.TIMEOUT, '超过 deadline，未写入输入框')
  }

  const written = await writeToComposer(composer, params.text, params.conversation)
  // ProseMirror 会把换行规范化，长度不会完全相等；只拦截明显被截断的情况。
  if (written < params.text.length * 0.9) {
    throw new BridgeError(
      ErrorCode.INTERNAL,
      `prompt 没有完整写入输入框：期望约 ${params.text.length} 字符，实际 ${written}`,
    )
  }

  if (params.submit === false) {
    return { submitted: false, chars: written, operationId: params.operationId }
  }

  try {
    await submitComposer(composer, params.text, deadlineAt, params.conversation)
  } catch (err) {
    // 发送确认失败时留下正面证据：记录输入框的规范化全文，恢复时逐字复核。
    if (op) op.composerTextAfterFailure = normalize(composer.innerText ?? composer.textContent ?? '')
    throw err
  }
  // 新一轮开始：此前的流式失败属于上一轮，不能让它把这一轮直接判死。
  resetStreamFailure()
  return { submitted: true, chars: written, operationId: params.operationId }
}

async function writeToComposer(
  el: HTMLElement,
  text: string,
  conversation?: string,
): Promise<number> {
  el.scrollIntoView({ block: 'center' })
  el.focus()
  await tick()
  assertConversationMatches(conversation, '消息写入')

  if (el instanceof HTMLTextAreaElement) {
    // 老版 textarea 由 React 托管，必须走原型上的原生 setter，否则 React 读不到新值。
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    return el.value.length
  }

  selectAllIn(el)
  document.execCommand('delete')

  // execCommand 触发的是浏览器原生 beforeinput/input，ProseMirror 能正常接住并更新内部文档；
  // 直接写 innerHTML 只会改渲染结果，ProseMirror 的状态还是空的，一发送就变成空消息。
  const inserted = document.execCommand('insertText', false, text)
  if (!inserted) pasteInto(el, text)
  await tick()

  let length = readComposerLength(el)
  if (length < text.length * 0.9) {
    // execCommand 对超长文本偶尔会失败，改用 paste 事件再来一次。
    assertConversationMatches(conversation, '消息重写')
    selectAllIn(el)
    document.execCommand('delete')
    pasteInto(el, text)
    await tick()
    length = readComposerLength(el)
  }
  return length
}

function readComposerLength(el: HTMLElement): number {
  // textarea 的内容在 value 上，innerText/textContent 是空的（S-03）。
  if (el instanceof HTMLTextAreaElement) return el.value.length
  return (el.innerText ?? el.textContent ?? '').replace(/\n$/, '').length
}

function selectAllIn(el: HTMLElement): void {
  const range = document.createRange()
  range.selectNodeContents(el)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function pasteInto(el: HTMLElement, text: string): void {
  const data = new DataTransfer()
  data.setData('text/plain', text)
  el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}

async function submitComposer(
  composer: HTMLElement,
  text: string,
  deadlineAt?: number,
  conversation?: string,
): Promise<void> {
  const assertInTime = (what: string) => {
    if (deadlineAt !== undefined && Date.now() > deadlineAt) {
      throw new BridgeError(ErrorCode.TIMEOUT, `超过 deadline，${what}未执行`)
    }
    assertConversationMatches(conversation, what)
  }
  // 发送确认不能看停止按钮——它会在回复结束后残留在 DOM 里（S-03 的教训）。
  // 可靠的依据是「用户消息节点真的多了一个」。
  const userTurnsBefore = queryAllFirst(SELECTORS.userMessage).length

  // 文本写进去后 React 要一轮渲染才会解禁发送按钮。
  // 等待窗口受绝对 deadline 约束，不是独立 8 秒（第九轮复验 2.1）。
  const budget = deadlineAt === undefined ? 8_000 : Math.max(deadlineAt - Date.now(), 0)
  const button = await waitFor(() => {
    const btn = queryFirst<HTMLButtonElement>(SELECTORS.sendButton)
    return btn && isVisible(btn) && !btn.disabled ? btn : null
  }, Math.min(8_000, budget))

  assertInTime('发送点击')
  if (button) {
    button.click()
  } else {
    // 按钮找不到就回退到 Enter：ChatGPT 的输入框把回车绑定为发送。
    composer.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }),
    )
  }

  // 确认消息真的发出去了：输入框被清空，且用户消息节点增加——
  // 固定大小的虚拟化窗口里新增一条会挤掉最旧一条，条数可能不变，
  // 所以「最后一条用户消息就是本次 payload」同样算数（而且是更强的证据）。
  const payloadHead = normalize(text).slice(0, 80)
  const accepted = await waitFor(() => {
    const cleared = readComposerLength(composer) === 0
    if (!cleared) return null
    const turns = queryAllFirst(SELECTORS.userMessage)
    if (turns.length > userTurnsBefore) return true
    const last = normalize(turns[turns.length - 1]?.textContent ?? '')
    return payloadHead.length > 0 && last.includes(payloadHead) ? true : null
  }, 10_000)

  if (!accepted) {
    // 此刻无法确定消息发没发出去——可能发了但 DOM 没按预期变化。
    // 调用方必须先核对页面（chatgpt_last_reply），而不是直接重发。
    throw new BridgeError(
      ErrorCode.OUTCOME_UNKNOWN,
      '发送结果未知：点击后输入框和用户消息数没有按预期变化。先用 chatgpt_last_reply 核对，确认没发出去再重试（携带相同 operationId 可安全重试）',
    )
  }
}

/* -------------------------------------------------------------------------- */
/* 附件                                                                        */
/* -------------------------------------------------------------------------- */

async function chatAttach(params: ActionParams['chat.attach'], deadlineAt?: number): Promise<ActionResult['chat.attach']> {
  assertConversationMatches(params.conversation, '附件设置')
  if (deadlineAt !== undefined && Date.now() > deadlineAt) {
    throw new BridgeError(ErrorCode.TIMEOUT, '超过 deadline，未设置附件')
  }
  if (!Array.isArray(params.files) || params.files.length === 0) {
    throw new BridgeError(ErrorCode.BAD_PARAMS, 'chat.attach 需要至少一个文件')
  }

  const input = queryFirst<HTMLInputElement>(SELECTORS.fileInput)
  if (!input) {
    throw new BridgeError(ErrorCode.ELEMENT_NOT_FOUND, '页面上找不到文件输入框，ChatGPT 可能改版了')
  }

  const data = new DataTransfer()
  for (const file of params.files) {
    if (deadlineAt !== undefined && Date.now() > deadlineAt) {
      throw new BridgeError(ErrorCode.TIMEOUT, '超过 deadline，附件未设置')
    }
    data.items.add(base64ToFile(file.base64, file.name, file.mimeType))
  }
  if (deadlineAt !== undefined && Date.now() > deadlineAt) {
    throw new BridgeError(ErrorCode.TIMEOUT, '超过 deadline，附件未设置')
  }
  assertConversationMatches(params.conversation, '附件设置')
  input.files = data.files
  input.dispatchEvent(new Event('change', { bubbles: true }))

  // 上传是异步的，等文件名出现在界面上才算真的挂上去了。
  const names = params.files.map((f) => f.name)
  const attached: string[] = []
  const uploadBudget = deadlineAt === undefined ? 45_000 : Math.max(deadlineAt - Date.now(), 0)
  const complete = await waitFor(() => {
    const body = document.body.innerText
    for (const name of names) {
      if (!attached.includes(name) && body.includes(displayName(name))) attached.push(name)
    }
    return attached.length === names.length ? true : null
  }, Math.min(45_000, uploadBudget), 500)

  if (!complete && attached.length === 0) {
    throw new BridgeError(
      ErrorCode.OUTCOME_UNKNOWN,
      '附件选择事件已经发出，但在预算内没有出现在界面上；可能仍在上传或已被拒绝，请先核对页面，不要直接重试',
    )
  }
  return { attached }
}

/** 界面上长文件名会被中间截断，用主干去匹配更稳。 */
function displayName(name: string): string {
  const stem = name.replace(/\.[^.]+$/, '')
  return stem.length > 12 ? stem.slice(0, 12) : stem
}

function base64ToFile(base64: string, name: string, mimeType: string): File {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return new File([bytes], name, { type: mimeType || 'application/octet-stream' })
}

/* -------------------------------------------------------------------------- */
/* 工具                                                                        */
/* -------------------------------------------------------------------------- */

function tick(ms = 60): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 轮询直到 probe 返回非 null，或超时返回 null。 */
async function waitFor<T>(probe: () => T | null, timeoutMs: number, intervalMs = 150): Promise<T | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== null) return value
    if (Date.now() >= deadline) return null
    await tick(intervalMs)
  }
}
