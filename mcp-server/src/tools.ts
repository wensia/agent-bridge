import { readFile, stat } from 'node:fs/promises'
import { basename, resolve as resolvePath } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { ActionName, ChatState, ErrorCode } from '../../shared/protocol.ts'
import type { ActionParams, ActionResult } from '../../shared/protocol.ts'
import type { Backend } from './backend.ts'
import { BridgeError } from './errors.ts'
import { CollabModeSchema, composeGuide } from './prompts.ts'

/** 单个附件的上限。源码 ZIP 正常都在几 MB，超过这个数多半是误把 node_modules 打进去了。 */
const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024

/**
 * 单次等待的时长上限。
 *
 * 不能按「ChatGPT Pro 可能跑几十分钟」来设：MCP 客户端对单个工具调用通常有 60 秒超时，
 * 一个阻塞 30 分钟的调用在真实 agent 里根本跑不完，只会以一句无信息量的
 * "Request timed out" 收场。所以这里分段等待 —— 没等到就正常返回「仍在生成」，
 * 由 agent 再调一次接着等。这既不打断页面上的生成，也不违反「不要催促」。
 */
const DEFAULT_WAIT_SECONDS = 50
const DEFAULT_POLL_SECONDS = 5

/** 留在 MCP 客户端默认 60 秒超时以内，让错误有机会带着上下文返回。 */
const SLOW_ACTION_TIMEOUT_MS = 50_000
const SEND_TOOL_BUDGET_MS = 55_000
const POST_SEND_LINK_BUDGET_MS = 3_500

/**
 * 页面侧读状态前要先把虚拟化列表滚到最新（最坏 25×250ms≈6.25 秒），background 还会
 * 再预留 2 秒余量。前置探测的 cap 必须盖得住这条路径，否则总预算还剩几十秒就先报超时。
 */
const STATUS_PROBE_CAP_MS = 12_000
const LAST_MESSAGE_PROBE_CAP_MS = 12_000

/** 一次页面探测至少要留出的时间；不够就别再起新一轮轮询。 */
const MIN_PROBE_BUDGET_MS = 2_000

/**
 * 发送前的会话快照，按会话分桶。
 * 判断「新回复出来了」不能只看消息条数：页面可能只渲染了用户那条，
 * 此时读到的最后一条仍是上一轮的旧回复。所以把旧回复的正文也记下来做对比。
 */
interface SendBaseline {
  messageCount: number
  lastText: string | null
  /**
   * 发送前是否真的读到了旧回复。
   * false 表示探测失败（超时、页面未就绪），此时 lastText 为 null 但不代表「没有旧回复」——
   * 等待逻辑必须退化成消息计数判据，否则会把上一轮回复当成本轮结果（现场问题 F-03）。
   */
  lastTextKnown: boolean
  sentAt: number
}

/** 每个会话各自一条基线；一个 MCP 进程可能交替服务多个会话。 */
const baselines = new Map<string, SendBaseline>()

/** 长驻 stdio 进程会一直累积基线（含完整回复正文），必须有界。 */
const BASELINE_LIMIT = 64
const BASELINE_TTL_MS = 6 * 60 * 60_000

/** 从 URL 或裸 id 里提取会话 id；提不出来返回 null，不能把整条 URL 当 key。 */
function conversationIdFrom(input: string | undefined): string | null {
  if (!input) return null
  const fromUrl = input.match(/\/c\/([0-9a-zA-Z-]+)/)
  if (fromUrl) return fromUrl[1]
  const trimmed = input.trim()
  return /^[0-9a-zA-Z-]{8,}$/.test(trimmed) ? trimmed : null
}

/** 基线 key 必须归一化成会话 id——完整 URL、裸 id、带 query 的 URL 是同一会话（B-01.6）。 */
function baselineKey(conversation: string | undefined): string {
  return conversationIdFrom(conversation) ?? 'default'
}

/**
 * 同一条基线可能有多个合法身份：调用方传的 conversation、页面自报的 URL、
 * 发送后才拿到的正式会话 id。全都登记，否则「不传 conversation 发送、按返回链接等待」
 * 这条工具文档明示的用法会查不到基线（现场问题 F-03）。
 */
function recordBaseline(keys: Iterable<string>, baseline: SendBaseline): void {
  for (const key of keys) {
    // 重新插入把最近使用的挪到队尾，淘汰时从队头开始就是最旧的。
    baselines.delete(key)
    baselines.set(key, baseline)
  }
  const now = Date.now()
  for (const [key, value] of baselines) {
    if (now - value.sentAt > BASELINE_TTL_MS) baselines.delete(key)
  }
  while (baselines.size > BASELINE_LIMIT) {
    const oldest = baselines.keys().next()
    if (oldest.done) break
    baselines.delete(oldest.value)
  }
}

/**
 * 读到的这条回复是不是发送前就存在的旧回复。
 * 正文相同不足以判定——本轮完全可能给出和上一轮一样的答复（例如都回 "OK"）。
 * 用户消息和助手回复各占一个 turn，计数涨满两条才说明本轮确实产生了新回复。
 */
function isStaleReply(
  message: ActionResult['chat.lastMessage'],
  baseline: SendBaseline | null,
): boolean {
  if (!baseline) return false
  const grew = message.messageCount >= baseline.messageCount + 2
  // 基线探测失败时没有正文可比，只能靠计数证明新回复已经出现。
  if (!baseline.lastTextKnown) return !grew
  if (baseline.lastText === null) return false
  return baseline.lastText === message.text && !grew
}

/** 同时指定 tabId 和 conversation 时下游会静默优先 tabId，可能操作到另一个会话。 */
function assertSingleTarget(tabId: number | undefined, conversation: string | undefined): void {
  if (tabId !== undefined && conversation !== undefined) {
    throw new BridgeError(
      ErrorCode.BAD_PARAMS,
      'tabId 和 conversation 只能传一个：两者可能指向不同页面，下游会静默优先 tabId 而忽略 conversation',
    )
  }
}

export function registerTools(server: McpServer, bridge: Backend): void {
  server.registerTool(
    'chatgpt_collab_guide',
    {
      title: '获取 ChatGPT Pro 协作协议',
      description:
        '当用户要求"和 ChatGPT Pro 探讨方案 / review 代码 / 按计划实现"时，先调用本工具获取完整的协作协议（角色分工、上下文传递策略、会话纪律、人工边界、验收流程、报告格式），然后严格按协议执行。协议与工具同仓库维护，不要凭记忆操作。',
      inputSchema: {
        mode: CollabModeSchema.describe(
          'discuss=探讨方案；review=审查代码；implement=按计划实现',
        ),
        task: z.string().min(1).describe('用户的需求原文，尽量完整，不要压缩'),
      },
    },
    async ({ mode, task }) => guard(async () => ok(composeGuide(mode, task))),
  )

  server.registerTool(
    'chatgpt_status',
    {
      title: '查看桥接与页面状态',
      description:
        '返回浏览器扩展是否已连接、有哪些 ChatGPT 标签页、指定会话处于什么状态（idle/generating/login_required）。任何流程开始前先调它确认链路通。',
      inputSchema: {
        conversation: z.string().optional().describe('会话 URL 或裸 id（/c/<id>）'),
      },
    },
    async ({ conversation }) => guard(async () => {
      const disconnected = () => ok(
        JSON.stringify(
          {
            connected: false,
            hint: '浏览器扩展未连接：确认 Chrome 已启动、Agent Bridge 扩展已启用，并在扩展 popup 里检查连接状态',
          },
          null,
          2,
        ),
      )
      const isDisconnected = (err: unknown): boolean =>
        err instanceof BridgeError && err.code === ErrorCode.NOT_CONNECTED
      if (!bridge.connected) return disconnected()

      let session: ActionResult['session.status']
      try {
        // AgentLink 在线只说明本进程连到了 hub；以 SESSION_STATUS 成功作为扩展在线的权威信号。
        session = await bridge.call(ActionName.SESSION_STATUS, {}, 10_000)
      } catch (err) {
        if (isDisconnected(err)) return disconnected()
        throw err
      }

      let page: unknown = null
      if (conversation !== undefined || session.tabs.length > 0) {
        try {
          page = await bridge.call(ActionName.CHAT_STATUS, { conversation }, 10_000)
        } catch (err) {
          // 首次查询之后断连时，旧快照已经不能代表现状——不能再顶着 connected:true 返回。
          if (isDisconnected(err)) return disconnected()
          page = pageStatusError(err)
        }
        // 显式 conversation 的状态查询可能精确收养或新建页面，旧 session 已经过时。
        // 刷新是尽力而为：失败不得覆盖上面已经拿到的 page 结果。
        if (conversation !== undefined) {
          try {
            session = await bridge.call(ActionName.SESSION_STATUS, {}, 5_000)
          } catch (err) {
            if (isDisconnected(err)) return disconnected()
          }
        }
      }
      return ok(JSON.stringify({ connected: true, ...session, page }, null, 2))
    }),
  )

  server.registerTool(
    'chatgpt_open',
    {
      title: '打开或复用 ChatGPT 标签页',
      description:
        '确保有一个可操作的 ChatGPT 标签页，标签页统一收进浏览器里的 "Agent Bridge" 分组管理。传会话 url（如 https://chatgpt.com/c/<id>）会按会话 id 精确查找：已打开就激活，没有就在分组下新建。不传 url（或传的不是具体会话）则复用分组内的标签页，分组里没有才新建——分组之外用户自己开的 ChatGPT 页面不会被触碰。',
      inputSchema: {
        url: z.string().url().optional().describe('要打开的会话地址，例如 https://chatgpt.com/c/<id>'),
        focus: z
          .boolean()
          .optional()
          .describe('是否把标签页切到前台。后台标签页会被浏览器节流，长任务建议设 true'),
      },
    },
    async ({ url, focus }) => guard(async () => {
      const tab = await bridge.call(ActionName.TABS_ENSURE, { url, focus }, SLOW_ACTION_TIMEOUT_MS)
      return ok(JSON.stringify(tab, null, 2))
    }),
  )

  server.registerTool(
    'chatgpt_new_conversation',
    {
      title: '开一个新会话',
      description:
        '在新标签页里开一个全新会话，确保没有上一轮的上下文、草稿和附件残留。多个互相独立的任务应该各自开一个新会话，避免上下文污染。首次 chatgpt_send 的返回值里有会话 URL，后续调用用 conversation 参数携带它。',
      inputSchema: {},
    },
    async () => guard(async () => {
      const tab = await bridge.call(ActionName.CHAT_NEW, {}, SLOW_ACTION_TIMEOUT_MS)
      // 新会话没有历史基线，无需清理——按会话分桶后互不影响
      return ok(JSON.stringify(tab, null, 2))
    }),
  )

  server.registerTool(
    'chatgpt_reload',
    {
      title: '重载会话标签页',
      description:
        '刷新指定会话的标签页。当动作报 TAB_NOT_READY 或持续超时（扩展更新后旧页面的 content script 会变成不响应的僵尸）时，用它自愈——这是唯一不需要用户动手的恢复手段。会中断该页面上正在进行的手动编辑，但对已提交的生成无影响（生成在服务端继续）。',
      inputSchema: {
        conversation: z.string().optional().describe('会话 URL 或裸 id（/c/<id>）'),
      },
    },
    async ({ conversation }) => guard(async () => {
      const tab = await bridge.call(ActionName.TABS_RELOAD, { conversation }, SLOW_ACTION_TIMEOUT_MS)
      return ok(JSON.stringify(tab, null, 2))
    }),
  )

  server.registerTool(
    'chatgpt_cleanup',
    {
      title: '整理 Agent Bridge 标签页分组',
      description:
        '关闭分组里没用过的空白新会话页，并把同一会话的多个标签页去重（保留能响应的那个）。正在执行动作的、被 agent 记住在用的标签页不会被碰。任务结束后或分组变乱时可以调用。',
      inputSchema: {},
    },
    async () => guard(async () => {
      const result = await bridge.call(ActionName.TABS_CLEANUP, {}, SLOW_ACTION_TIMEOUT_MS)
      return ok(JSON.stringify(result, null, 2))
    }),
  )

  server.registerTool(
    'chatgpt_attach',
    {
      title: '上传本地文件到当前会话',
      description:
        '把本地文件挂到 ChatGPT 输入框（用于上传源码 ZIP 等）。必须在 chatgpt_send 之前调用。返回每个文件的大小与 SHA-256，可直接用于记录基线。',
      inputSchema: {
        paths: z
          .array(z.string())
          .min(1)
          .describe('本地文件的绝对路径列表'),
        conversation: z
          .string()
          .optional()
          .describe('会话 URL 或裸 id（/c/<id>）。任务的持久身份，比 tabId 更稳：标签页关了会自动按 URL 重开'),
      },
    },
    async ({ paths, conversation }) => guard(async () => {
      const files: Array<{ name: string; mimeType: string; base64: string }> = []
      const digests: Array<{ name: string; path: string; bytes: number; sha256: string }> = []

      for (const raw of paths) {
        const path = resolvePath(raw)
        const info = await stat(path).catch(() => null)
        if (!info?.isFile()) throw new BridgeError(ErrorCode.BAD_PARAMS, `不是一个可读文件：${path}`)
        if (info.size > MAX_ATTACHMENT_BYTES) {
          throw new BridgeError(
            ErrorCode.BAD_PARAMS,
            `文件超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)}MB 上限：${path}（${info.size} 字节）`,
          )
        }
        const buffer = await readFile(path)
        // stat 之后文件仍可能增长；真正决定上传体积的是读到的字节数。
        if (buffer.length > MAX_ATTACHMENT_BYTES) {
          throw new BridgeError(
            ErrorCode.BAD_PARAMS,
            `文件超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)}MB 上限：${path}（${buffer.length} 字节）`,
          )
        }
        const name = basename(path)
        files.push({ name, mimeType: guessMime(name), base64: buffer.toString('base64') })
        digests.push({
          name,
          path,
          bytes: buffer.length,
          sha256: createHash('sha256').update(buffer).digest('hex'),
        })
      }

      const result = await bridge.call(ActionName.CHAT_ATTACH, { files, conversation }, SLOW_ACTION_TIMEOUT_MS)
      return ok(JSON.stringify({ attached: result.attached, files: digests }, null, 2))
    }),
  )

  server.registerTool(
    'chatgpt_send',
    {
      title: '发送 prompt',
      description:
        '把文本写进 ChatGPT 输入框并发送。支持很长的 prompt。发送前会记录会话基线，供 chatgpt_wait_reply 判断新回复。上一轮还在生成时会直接报错，不会打断它。',
      inputSchema: {
        text: z.string().min(1).describe('要发送的完整 prompt'),
        submit: z
          .boolean()
          .optional()
          .describe('false 表示只填入不发送，便于人工过目后手动发送，默认 true'),
        conversation: z
          .string()
          .optional()
          .describe('会话 URL 或裸 id（/c/<id>）。任务的持久身份，比 tabId 更稳：标签页关了会自动按 URL 重开'),
        operation_id: z
          .string()
          .optional()
          .describe(
            '幂等键：首次调用留空（会自动生成），因 OUTCOME_UNKNOWN/超时需要重试时，把上次返回的 operationId 原样带上，页面侧会返回首次结果而不会重复发送',
          ),
        retry_confirmed: z
          .boolean()
          .optional()
          .describe('仅在已用 chatgpt_last_reply 核对页面、确认消息没发出去后传 true：清除该 operation_id 的未知状态并真正重试'),
      },
    },
    async ({ text, submit, conversation, operation_id, retry_confirmed }) => guard(async () => {
      if (retry_confirmed && !operation_id) {
        throw new BridgeError(
          ErrorCode.BAD_PARAMS,
          'retry_confirmed 必须搭配上次返回的 operation_id 一起用——它的语义是「确认那次发送没成功」，没有 operation_id 就无所指',
        )
      }
      const toolDeadline = Date.now() + SEND_TOOL_BUDGET_MS
      // operationId 必须在调用前定下来，并且出错时也要回传。
      const opId = operation_id ?? randomUUID()
      const scoped = { conversation }
      const before = await callBeforeDeadline(
        bridge,
        ActionName.CHAT_STATUS,
        scoped,
        toolDeadline,
        STATUS_PROBE_CAP_MS,
      )
      if (before.state === ChatState.LOGIN_REQUIRED) {
        throw new BridgeError(ErrorCode.LOGIN_REQUIRED, 'ChatGPT 需要登录或人工验证')
      }

      // 基线身份：调用方给的 conversation、页面自报的 URL，以及发送后才拿到的正式 id。
      const baselineKeys = new Set<string>([baselineKey(conversation)])
      const pageConversationId = conversationIdFrom(before.url)
      if (pageConversationId) baselineKeys.add(pageConversationId)

      // 新会话还没有任何回复，读不到属正常情况；但只有 ELEMENT_NOT_FOUND 才等于「确实没有旧回复」，
      // 超时/页面未就绪必须记成「未知」，否则等待逻辑会失去旧回复保护。
      let previous: string | null = null
      let previousKnown = true
      try {
        previous = (await callBeforeDeadline(
          bridge,
          ActionName.CHAT_LAST_MESSAGE,
          scoped,
          toolDeadline,
          LAST_MESSAGE_PROBE_CAP_MS,
        )).text
      } catch (err) {
        if (err instanceof BridgeError && err.code === ErrorCode.LOGIN_REQUIRED) throw err
        previousKnown = err instanceof BridgeError && err.code === ErrorCode.ELEMENT_NOT_FOUND
      }

      let result: ActionResult['chat.send']
      try {
        const sendRemaining = toolDeadline - Date.now() - POST_SEND_LINK_BUDGET_MS
        if (sendRemaining <= 3_000) {
          throw new BridgeError(ErrorCode.TIMEOUT, '发送前置探测耗尽了工具预算，消息未发送')
        }
        const sendCap = Math.min(SLOW_ACTION_TIMEOUT_MS, sendRemaining)
        result = await bridge.call(
          ActionName.CHAT_SEND,
          { text, submit, conversation, operationId: opId, retryConfirmed: retry_confirmed },
          sendCap,
        )
      } catch (err) {
        if (err instanceof BridgeError) {
          throw new BridgeError(err.code, `${err.message}（operationId: ${opId}）`, err.detail)
        }
        throw err
      }
      const baseline: SendBaseline = {
        messageCount: before.messageCount,
        lastText: previous,
        lastTextKnown: previousKnown,
        sentAt: Date.now(),
      }
      if (result.submitted) recordBaseline(baselineKeys, baseline)

      // 发送副作用已经成功，取链接只能用很短的独立预算；拿不到链接不能把成功改判成超时。
      // submit=false 时页面不会产生新会话 id，白等一轮没有意义。
      const linkDeadline = Math.min(toolDeadline, Date.now() + POST_SEND_LINK_BUDGET_MS)
      let link: ActionResult['chat.link'] | null = null
      do {
        link = await callBeforeDeadline(
          bridge,
          ActionName.CHAT_LINK,
          scoped,
          linkDeadline,
          1_000,
        ).catch(() => null)
        if (link?.conversationId || !result.submitted) break
        await sleepBeforeDeadline(400, linkDeadline)
      } while (Date.now() < linkDeadline)

      // 不传 conversation 发送、再按返回链接等待是工具文档明示的用法；
      // 基线必须同时挂到正式会话 id 上，否则 wait 查不到基线会误收上一轮旧回复。
      if (result.submitted && link?.conversationId && !baselineKeys.has(link.conversationId)) {
        baselineKeys.add(link.conversationId)
        recordBaseline(baselineKeys, baseline)
      }
      return ok(JSON.stringify({ ...result, conversation: link }, null, 2))
    }),
  )

  server.registerTool(
    'chatgpt_wait_reply',
    {
      title: '等待并读取本轮回复',
      description:
        '分段等待本轮回复。等到了就返回完整正文和代码块；没等到会正常返回「仍在生成」，此时直接再调一次本工具接着等，不要重发消息。ChatGPT Pro 的深度推理可能跑几十分钟，反复调用本工具是预期用法，不算催促。',
      inputSchema: {
        timeout_seconds: z
          .number()
          .int()
          .positive()
          .max(7200)
          .optional()
          .describe(
            `单次等待秒数，默认 ${DEFAULT_WAIT_SECONDS}。默认值贴着 MCP 客户端的 60 秒请求超时来定，调大前先确认客户端超时也调大了`,
          ),
        poll_seconds: z
          .number()
          .positive()
          .max(60)
          .optional()
          .describe(`轮询间隔秒数，默认 ${DEFAULT_POLL_SECONDS}`),
        conversation: z
          .string()
          .optional()
          .describe('会话 URL 或裸 id（/c/<id>）。任务的持久身份，比 tabId 更稳：标签页关了会自动按 URL 重开'),
      },
    },
    async ({ timeout_seconds, poll_seconds, conversation }) => guard(async () => {
      const scoped = { conversation }
      const timeoutMs = (timeout_seconds ?? DEFAULT_WAIT_SECONDS) * 1000
      const pollMs = (poll_seconds ?? DEFAULT_POLL_SECONDS) * 1000
      const startedAt = Date.now()
      const deadline = startedAt + timeoutMs

      let lastSeenText: string | null = null
      let stableRounds = 0
      let lastStatus: ActionResult['chat.status'] | null = null
      let lastMessage: ActionResult['chat.lastMessage'] | null = null
      let probeError: string | null = null

      /** 定位/连接类故障继续空等毫无意义，必须原样抛出让 guard 给出可执行的恢复指引。 */
      const rethrowFatal = (err: unknown): void => {
        if (!(err instanceof BridgeError)) return
        if (
          err.code === ErrorCode.LOGIN_REQUIRED
          || err.code === ErrorCode.NOT_CONNECTED
          || err.code === ErrorCode.NO_TAB
          || err.code === ErrorCode.TAB_NOT_READY
          || err.code === ErrorCode.BAD_PARAMS
        ) {
          throw err
        }
      }
      // send 传了 conversation、wait 没传（或反过来）时也要找得到基线。
      const findBaseline = (): SendBaseline | null => {
        const direct = baselines.get(baselineKey(conversation))
        if (direct) return direct
        const fromPage = conversationIdFrom(lastStatus?.url)
        return fromPage ? baselines.get(fromPage) ?? null : null
      }
      const complete = async (message: ActionResult['chat.lastMessage'], confirmed: boolean) => {
        const link = await callBeforeDeadline(
          bridge,
          ActionName.CHAT_LINK,
          scoped,
          deadline,
          Math.min(2_000, Math.max(deadline - Date.now(), 1)),
        ).catch(() => null)
        return ok(
          [
            `等待 ${Math.round((Date.now() - startedAt) / 1000)} 秒后收到完整回复。`,
            confirmed ? '' : '（本段预算只够一次采样：回复已标记生成完成，但没有第二次比对确认。）',
            link ? `会话链接：${link.url}` : '',
            `代码块数量：${message.codeBlocks.length}`,
            '',
            '--- 回复正文 ---',
            message.text,
          ]
            .filter(Boolean)
            .join('\n'),
        )
      }

      while (Date.now() < deadline) {
        try {
          lastStatus = await callBeforeDeadline(
            bridge,
            ActionName.CHAT_STATUS,
            scoped,
            deadline,
            Math.min(STATUS_PROBE_CAP_MS, deadline - Date.now()),
          )
        } catch (err) {
          rethrowFatal(err)
          probeError = err instanceof Error ? err.message : String(err)
          // 页面探测本身无响应时继续空等没有意义，按本段正常结束并报告真实状态。
          break
        }

        if (lastStatus.state === ChatState.LOGIN_REQUIRED) {
          throw new BridgeError(ErrorCode.LOGIN_REQUIRED, '等待过程中登录态失效')
        }
        // 承载本轮回复的流式接口失败：这一轮确定死了，继续等只会等到超时。
        // 光看 DOM 是发现不了的——页面可能仍然挂着停止按钮。
        const fatal = lastStatus.trouble?.network
        if (fatal?.fatal) {
          throw new BridgeError(
            ErrorCode.TAB_NOT_READY,
            `本轮回复的后端请求失败（${fatal.path} → ${fatal.status || '请求未送达'}），生成已中断，继续等待没有意义`,
            lastStatus.trouble?.banner ? `页面提示：${lastStatus.trouble.banner}` : fatal.detail,
          )
        }
        if (lastStatus.state === ChatState.GENERATING || lastStatus.state === ChatState.LOADING) {
          stableRounds = 0
          await sleepBeforeDeadline(pollMs, deadline)
          continue
        }

        try {
          lastMessage = await callBeforeDeadline(
            bridge,
            ActionName.CHAT_LAST_MESSAGE,
            scoped,
            deadline,
            Math.min(LAST_MESSAGE_PROBE_CAP_MS, deadline - Date.now()),
          )
        } catch (err) {
          // 「会话里还没有助手回复」是等待中的正常状态，其余定位类故障必须上抛。
          if (!(err instanceof BridgeError && err.code === ErrorCode.ELEMENT_NOT_FOUND)) rethrowFatal(err)
          probeError = err instanceof Error ? err.message : String(err)
          await sleepBeforeDeadline(pollMs, deadline)
          continue
        }
        if (!lastMessage.complete) {
          stableRounds = 0
          await sleepBeforeDeadline(pollMs, deadline)
          continue
        }
        // 读到的还是发送前那条回复：新回复尚未渲染出来。
        if (isStaleReply(lastMessage, findBaseline())) {
          stableRounds = 0
          lastSeenText = null
          await sleepBeforeDeadline(pollMs, deadline)
          continue
        }

        if (lastMessage.text === lastSeenText) {
          stableRounds += 1
          // 连续两轮内容不变才收尾，避开流式输出的短暂停顿。
          if (stableRounds >= 1) return complete(lastMessage, true)
        } else {
          lastSeenText = lastMessage.text
          stableRounds = 0
        }
        // 预算不足以再采一次样时，不能把已经读到的完整回复丢掉后报「尚未完成」——
        // timeout_seconds <= poll_seconds 时那会变成永远返回不了结果（合法参数即可触发）。
        if (deadline - Date.now() <= pollMs + MIN_PROBE_BUDGET_MS) {
          return complete(lastMessage, false)
        }
        await sleepBeforeDeadline(pollMs, deadline)
      }

      // 严格截止：deadline 后不再追加 status/lastMessage RPC，直接使用循环中最后一次真实快照。
      return ok(
        [
          `等待 ${Math.round((Date.now() - startedAt) / 1000)} 秒，回复尚未完成（页面状态：${lastStatus?.state ?? '未知'}）。`,
          lastMessage && !lastMessage.complete ? `已生成约 ${lastMessage.text.length} 字符。` : '',
          probeError ? `最后一次页面探测失败：${probeError}` : '',
          '页面上的生成没有被打断。再调一次本工具接着等，不要重发消息。',
        ]
          .filter(Boolean)
          .join('\n'),
      )
    }),
  )

  server.registerTool(
    'chatgpt_last_reply',
    {
      title: '立即读取最后一条回复',
      description:
        '不等待，直接读指定会话最后一条助手回复。返回值里的 complete 表示回复是否已经生成完；用于中途查看进度或恢复被中断的流程。',
      inputSchema: {
        conversation: z.string().optional().describe('会话 URL 或裸 id（/c/<id>）'),
      },
    },
    async ({ conversation }) => guard(async () => {
      // 这个工具的正事就是把 ChatGPT Pro 的长篇交付读回来：超长回复的渲染推进和
      // Markdown 还原本来就慢，默认 20 秒预算不够，按慢动作给足。
      const message = await bridge.call(ActionName.CHAT_LAST_MESSAGE, { conversation }, SLOW_ACTION_TIMEOUT_MS)
      return ok(
        [
          `complete=${message.complete}  消息数=${message.messageCount}  代码块=${message.codeBlocks.length}`,
          '',
          message.text,
        ].join('\n'),
      )
    }),
  )

  server.registerTool(
    'chatgpt_link',
    {
      title: '获取当前会话链接',
      description: '返回会话的 URL 和 id，用于把对话链接记录进交付报告，后续可用 chatgpt_open 跳回来。',
      inputSchema: {
        conversation: z.string().optional().describe('会话 URL 或裸 id（/c/<id>）'),
      },
    },
    async ({ conversation }) => guard(async () => {
      const link = await bridge.call(ActionName.CHAT_LINK, { conversation })
      return ok(JSON.stringify(link, null, 2))
    }),
  )

  server.registerTool(
    'page_text',
    {
      title: '读取页面文本',
      description:
        '读取当前标签页（或指定选择器元素）的可见文本，用于 ChatGPT 之外的通用页面。需要先在扩展 popup 里授予全站权限。',
      inputSchema: {
        tabId: z.number().int().optional().describe('目标标签页 id；显式指定时可作用于已授权的非 ChatGPT 页面'),
        selector: z.string().optional().describe('CSS 选择器，不传则读整个页面'),
        max_chars: z.number().int().positive().max(200_000).optional().describe('最多返回多少字符，默认 20000'),
        conversation: z.string().optional().describe('会话 URL 或裸 id（/c/<id>）'),
      },
    },
    async ({ tabId, selector, max_chars, conversation }) => guard(async () => {
      assertSingleTarget(tabId, conversation)
      const result = await bridge.call(ActionName.PAGE_TEXT, { tabId, selector, maxChars: max_chars, conversation })
      return ok(result.truncated ? `${result.text}\n\n[已截断]` : result.text)
    }),
  )

  server.registerTool(
    'page_query',
    {
      title: '探查页面元素',
      description:
        '返回匹配选择器的元素及其文本、data-testid、aria-label，以及一个可直接回喂给 page_click 的稳定选择器。用于选择器未知或页面改版时先看清结构再动手。',
      inputSchema: {
        tabId: z.number().int().optional().describe('目标标签页 id；显式指定时可作用于已授权的非 ChatGPT 页面'),
        selector: z.string().describe('CSS 选择器，例如 button 或 [role="menuitem"]'),
        limit: z.number().int().positive().max(100).optional().describe('最多返回多少个，默认 30'),
        conversation: z.string().optional().describe('会话 URL 或裸 id（/c/<id>）'),
      },
    },
    async ({ tabId, selector, limit, conversation }) => guard(async () => {
      assertSingleTarget(tabId, conversation)
      const result = await bridge.call(ActionName.PAGE_QUERY, { tabId, selector, limit, conversation })
      return ok(JSON.stringify(result, null, 2))
    }),
  )

  server.registerTool(
    'page_click',
    {
      title: '点击页面元素',
      description:
        '点击匹配选择器的第一个元素，用于 ChatGPT 之外的通用页面。需要先在扩展 popup 里授予全站权限。',
      inputSchema: {
        tabId: z.number().int().optional().describe('目标标签页 id；显式指定时可作用于已授权的非 ChatGPT 页面'),
        selector: z.string().describe('CSS 选择器'),
        conversation: z.string().optional().describe('会话 URL 或裸 id（/c/<id>）'),
      },
    },
    async ({ tabId, selector, conversation }) => guard(async () => {
      assertSingleTarget(tabId, conversation)
      await bridge.call(ActionName.PAGE_CLICK, { tabId, selector, conversation })
      return ok(`已点击 ${selector}`)
    }),
  )
}

/* -------------------------------------------------------------------------- */
/* 工具                                                                        */
/* -------------------------------------------------------------------------- */

function pageStatusError(err: unknown): Record<string, string> {
  if (!(err instanceof BridgeError)) {
    return { error: err instanceof Error ? err.message : String(err) }
  }

  const result: Record<string, string> = { code: err.code, error: err.message }
  if (err.detail) result.detail = err.detail
  if (err.code === ErrorCode.TAB_NOT_READY) {
    result.hint = '页面暂不可操作；如果是扩展更新后的僵尸 content script，调用 chatgpt_reload 恢复'
  } else if (err.code === ErrorCode.OUTCOME_UNKNOWN) {
    result.hint = '定位或页面动作结果未知，先核对真实页面状态，不要盲目重试'
  } else if (err.code === ErrorCode.LOGIN_REQUIRED) {
    result.hint = '需要人工处理登录、账号选择、验证码或两步验证，自动化必须停止'
  }
  return result
}

async function callBeforeDeadline<A extends ActionName>(
  bridge: Backend,
  action: A,
  params: ActionParams[A],
  deadline: number,
  capMs: number,
): Promise<ActionResult[A]> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    throw new BridgeError(ErrorCode.TIMEOUT, `动作 ${action} 未能在工具 deadline 前开始`)
  }
  return bridge.call(action, params, Math.max(1, Math.min(remaining, capMs)))
}

async function sleepBeforeDeadline(ms: number, deadline: number): Promise<void> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return
  await new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, remaining)))
}

function ok(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] }
}

function fail(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

/** 统一把桥接层的错误翻译成 agent 能据此决策的提示，而不是把堆栈直接甩出去。 */
async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof BridgeError) {
      switch (err.code) {
        case ErrorCode.LOGIN_REQUIRED:
          return fail(
            `需要人工介入：${err.message}。登录、账号选择、验证码、两步验证都必须由人来完成，不要尝试自动绕过，请停下来通知用户。`,
          )
        case ErrorCode.NOT_CONNECTED:
          return fail(`${err.message}`)
        case ErrorCode.NO_TAB:
          return fail(`${err.message}。先调用 chatgpt_open。`)
        case ErrorCode.TAB_NOT_READY:
          return fail(`${err.message}${err.detail ? `\n底层原因：${err.detail}` : ''}`)
        case ErrorCode.BUSY:
          return fail(`${err.message}。先用 chatgpt_wait_reply 等这一轮结束。`)
        case ErrorCode.OUTCOME_UNKNOWN:
          // chatgpt_send 会把 operationId 追加进 message；只有它才有幂等重试通道。
          return fail(
            err.message.includes('operationId:')
              ? `${err.message}\n处理规则：①先用 chatgpt_last_reply / chatgpt_status 核对页面真实状态；②确认已发出就不要重试；③确认未发出，用相同 operation_id + retry_confirmed=true 重试 chatgpt_send（这是唯一能清除未知状态的方式）。`
              : `${err.message}\n处理规则：先核对页面真实状态再决定下一步，不要直接重试——这个动作可能已经生效了。`,
          )
        case ErrorCode.ELEMENT_NOT_FOUND:
          return fail(
            `${err.message}。可以先用 page_query 看清当前页面结构；如果是 ChatGPT 界面改版，需要更新扩展里 src/content/selectors.ts 的选择器。`,
          )
        default:
          return fail(`${err.code}: ${err.message}${err.detail ? `\n${err.detail}` : ''}`)
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    return fail(`内部错误：${message}`)
  }
}

function guessMime(name: string): string {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  const table: Record<string, string> = {
    zip: 'application/zip',
    gz: 'application/gzip',
    tgz: 'application/gzip',
    tar: 'application/x-tar',
    json: 'application/json',
    md: 'text/markdown',
    txt: 'text/plain',
    log: 'text/plain',
    patch: 'text/x-patch',
    diff: 'text/x-diff',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    pdf: 'application/pdf',
  }
  return table[ext] ?? 'application/octet-stream'
}
