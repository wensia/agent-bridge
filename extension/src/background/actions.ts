import { ActionName, ChatState, ErrorCode } from '../shared/protocol'
import type { ActionParams, ActionResult, TabInfo } from '../shared/protocol'
import { BridgeError } from '../shared/errors'
import {
  assertManagedRecoveryIdle,
  assertManagedTabReady,
  assertPageTabReady,
  awaitNavigation,
  beginManagedRecovery,
  clearFence,
  clearFenceKeys,
  clearManagedRecoveryFailure,
  clearPoison,
  clearSettledWriteFence,
  conversationIdOf,
  createManagedChatTab,
  endManagedRecovery,
  failManagedRecovery,
  hasInflightBarrier,
  hasRecentInjectionFailure,
  isChatUrl,
  isManagedRecoveryActive,
  isManagedTab,
  managedTabInfo,
  navDrains,
  NEW_CHAT_URL,
  persistFence,
  poisonedTabs,
  poisonTabs,
  queryGroupChatTabs,
  queryManagedGroups,
  recoveringTabs,
  registerWriteDrain,
  resolvePageTab,
  resolveTabId,
  sendToContent,
  snapshotFenceKeys,
  toTabInfo,
  trackNavigation,
  writeDrains,
} from './tabs'
import type { NavigationOutcome } from './tabs'
import { allRememberedTabs, claimUnrememberedTab, forgetTabIf, log, recallTab, rememberTab } from './settings'

/** 转发给页面的动作；其余动作需要 tabs/scripting 权限，只能在 background 做。 */
const CONTENT_ACTIONS = new Set<string>([
  ActionName.CHAT_SEND,
  ActionName.CHAT_ATTACH,
  ActionName.CHAT_STATUS,
  ActionName.CHAT_LAST_MESSAGE,
  ActionName.CHAT_LINK,
])

/**
 * 写动作：同一标签页上必须串行。
 * chat.send 是典型 check-then-act（看状态→清空→写入→点击），两个并发请求
 * 交错执行会把 A 的发送点击落在 B 写入的内容上（B-04）。
 */
const WRITE_ACTIONS = new Set<string>([
  ActionName.CHAT_SEND,
  ActionName.CHAT_ATTACH,
  ActionName.CHAT_NEW,
  ActionName.PAGE_CLICK,
])

const tabQueues = new Map<number, Promise<unknown>>()
let ensureQueue: Promise<unknown> = Promise.resolve()

function withEnsureLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = ensureQueue.then(fn, fn)
  ensureQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

/** 该标签页是否有排队中的写动作。 */
function hasQueuedWrite(tabId: number): boolean {
  return tabQueues.has(tabId)
}

/** 队列任务开始执行所需的最小剩余预算；不足就不许开始，防止超时后才执行副作用（B-04.2）。 */
const MIN_SAFE_BUDGET_MS = 3_000

/**
 * 等待标签页上的屏障，但受调用方 deadline 约束。
 * 等待期间不会产生任何副作用，所以到期报 TIMEOUT（明确「未执行」）是安全且更有用的：
 * 无界等待会让调用方在上游先超时，把确定语义退化成 OUTCOME_UNKNOWN。
 */
async function awaitBarriers(
  barriers: Array<Promise<unknown> | undefined>,
  deadline: number,
  label: string,
): Promise<void> {
  const pending = barriers.filter((d): d is Promise<unknown> => d !== undefined)
  if (pending.length === 0) return
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    throw new BridgeError(ErrorCode.TIMEOUT, `${label}到达时已超过 deadline，动作未执行`)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BridgeError(ErrorCode.TIMEOUT, `${label}等待该标签页的写/导航屏障超过 deadline，动作未执行`)),
      remaining,
    )
  })
  try {
    await Promise.race([Promise.allSettled(pending), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function withTabLock<T>(tabId: number, deadline: number, fn: (budgetMs: number) => Promise<T>): Promise<T> {
  const prev = tabQueues.get(tabId) ?? Promise.resolve()
  let started = false
  const run = async (): Promise<T> => {
    // 开始执行前，先等这个标签页上所有现存的写/导航屏障——
    // 只等 tabQueues 会漏掉「上个动作超时返回但导航仍在继续」的场景（第六轮复验 1.2）。
    await awaitBarriers([writeDrains.get(tabId), navDrains.get(tabId)], deadline, '排队等待中：')
    const remaining = deadline - Date.now()
    if (remaining <= MIN_SAFE_BUDGET_MS) {
      // 还没开始执行就超时是安全的——副作用尚未发生，可以放心报 TIMEOUT。
      throw new BridgeError(ErrorCode.TIMEOUT, '排队等待超时，动作未执行')
    }
    started = true
    return fn(remaining)
  }

  // result 只代表本次调用，必须及时把 OUTCOME_UNKNOWN/TIMEOUT 交还调用方；
  // drain 仅进入 queue tail，不能反向拖住已经产生的结果（第十轮复验）。
  const result = prev.then(run, run)
  const tail = result.then(
    async () => {
      await Promise.allSettled(
        [writeDrains.get(tabId), navDrains.get(tabId)].filter((d): d is Promise<unknown> => d !== undefined),
      )
    },
    async () => {
      await Promise.allSettled(
        [writeDrains.get(tabId), navDrains.get(tabId)].filter((d): d is Promise<unknown> => d !== undefined),
      )
    },
  )
  const tracker = tail.then(
    () => undefined,
    () => undefined,
  )
  tabQueues.set(tabId, tracker)
  void tracker.then(() => {
    if (tabQueues.get(tabId) === tracker) tabQueues.delete(tabId)
  })

  // 排队本身也要服从 deadline：run 到期后不会调用 fn，所以提前把 TIMEOUT 交还调用方是安全的。
  // fn 一旦开始就不再抢答——它自己的 OUTCOME_UNKNOWN/TIMEOUT 语义更准确。
  let queuedTimer: ReturnType<typeof setTimeout> | undefined
  const queued = new Promise<never>((_, reject) => {
    queuedTimer = setTimeout(() => {
      if (!started) reject(new BridgeError(ErrorCode.TIMEOUT, '排队等待超过 deadline，动作未执行'))
    }, Math.max(deadline - Date.now(), 0))
  })
  try {
    return await Promise.race([result, queued])
  } finally {
    if (queuedTimer !== undefined) clearTimeout(queuedTimer)
  }
}

async function verifyManagedTabReady(tabId: number, allowPoisonedRecovery = false): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab || !(await isManagedTab(tab))) {
    throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${tabId} 已离开 Agent Bridge 受管分组`)
  }
  // 必须是最后一个同步步骤；调用方紧接着执行副作用，中间不得再 await。
  assertManagedTabReady(tabId, allowPoisonedRecovery)
}

const RECOVERY_START_BUDGET_MS = 60_000
let managedRecoveryPromise: Promise<void> | undefined

/**
 * 安装/更新恢复使用 single-flight。函数调用本身会同步置门闩，所以 onInstalled
 * 无需先 await 任何 bootstrap，就能封闭“查询目标 → 批量 poison”之前的窗口。
 */
export function recoverManagedTabs(ready: Promise<unknown> = Promise.resolve()): Promise<void> {
  if (managedRecoveryPromise) return managedRecoveryPromise
  // 调用本身同步置门闩；真正查询/刷新必须等冷启动 fence 恢复完成。
  beginManagedRecovery()
  const run = ready.then(() => doRecoverManagedTabs())
  managedRecoveryPromise = run.then(
    async () => {
      await clearManagedRecoveryFailure()
    },
    async (err: unknown) => {
      await failManagedRecovery().catch(() => {})
      throw err
    },
  ).finally(() => {
    endManagedRecovery()
    managedRecoveryPromise = undefined
  })
  return managedRecoveryPromise
}

async function doRecoverManagedTabs(): Promise<void> {
  let tabs: Array<chrome.tabs.Tab & { id: number }>
  try {
    tabs = (await queryGroupChatTabs()).filter(
      (tab): tab is chrome.tabs.Tab & { id: number } => tab.id !== undefined,
    )
  } catch (err) {
    throw new BridgeError(
      ErrorCode.TAB_NOT_READY,
      '无法查询受管标签页，恢复已按安全策略停止',
      err instanceof Error ? err.message : String(err),
    )
  }
  if (tabs.length === 0) {
    await log('info', '扩展更新恢复：受管分组内没有标签页，无需刷新').catch(() => {})
    return
  }
  // 成功路径也要留痕：没有这条日志就无法判断自动恢复到底跑没跑，
  // 只能靠「后续调用是不是还撞上僵尸 content script」反推（排查时吃过这个亏）。
  await log('info', `扩展更新恢复：开始刷新 ${tabs.length} 个受管标签页`).catch(() => {})

  for (const tab of tabs) recoveringTabs.add(tab.id)
  try {
    try {
      await poisonTabs(tabs.map((tab) => tab.id))
    } catch (err) {
        throw new BridgeError(
        ErrorCode.TAB_NOT_READY,
        '无法持久化扩展更新恢复屏障，受管标签页操作已暂停',
        err instanceof Error ? err.message : String(err),
      )
    }

    // 每个标签页使用独立 tab 锁，可并行等待各自的旧 drain；最坏阻塞取决于
    // 最慢的一页，而不是标签页数量乘以 NAV_DRAIN_CAP_MS。
    const results = await Promise.allSettled(tabs.map((tab) => recoverManagedTab(tab.id)))
    const tally = { reloaded: 0, skipped: 0, failed: 0, fatal: 0 }
    for (const result of results) {
      if (result.status === 'rejected') tally.fatal += 1
      else tally[result.value] += 1
    }
    await log(
      'info',
      `扩展更新恢复：完成，已刷新 ${tally.reloaded}，跳过 ${tally.skipped}，失败 ${tally.failed + tally.fatal}`,
    ).catch(() => {})

    // 单页恢复失败但已可靠隔离的，只记日志；连隔离都建立不起来的必须上抛，
    // 否则全局失败门闩会被清掉，那个页面就在毫无屏障的情况下继续接单。
    const fatal = results.find((result) => result.status === 'rejected')
    if (fatal && fatal.status === 'rejected') throw fatal.reason
  } finally {
    for (const tab of tabs) recoveringTabs.delete(tab.id)
  }
}

/** 单个标签页的恢复结局，供上层汇总统计——不能把「跳过」和「刷新成功」混为一谈。 */
type RecoveryOutcome = 'reloaded' | 'skipped' | 'failed'

async function recoverManagedTab(tabId: number): Promise<RecoveryOutcome> {
  const deadline = Date.now() + RECOVERY_START_BUDGET_MS
  try {
    return await withTabLock(tabId, deadline, async (): Promise<RecoveryOutcome> => {
      const current = await chrome.tabs.get(tabId).catch(() => null)
      if (!current || !(await isManagedTab(current))) {
        poisonedTabs.delete(tabId)
        await clearPoison(tabId)
        await log('info', `标签页 ${tabId} 已离开受管分组，跳过扩展更新恢复`).catch(() => {})
        return 'skipped'
      }

      // 只退休恢复开始前已经存在的 write fence，绝不能按前缀删除并发新一代。
      const staleWriteFences = await snapshotFenceKeys(tabId, 'write')
      const fenceGen = await persistFence(tabId, 'navigation')
      if (Date.now() >= deadline) {
        await clearFence(tabId, fenceGen)
        throw new BridgeError(ErrorCode.TIMEOUT, `标签页 ${tabId} 恢复排队超时，未执行刷新`)
      }

      // persistFence 期间用户可能移组；自动恢复自身持有全局门闩，只复核最新所有权。
      const finalTab = await chrome.tabs.get(tabId).catch(() => null)
      if (!finalTab || !(await isManagedTab(finalTab))) {
        await clearFence(tabId, fenceGen)
        poisonedTabs.delete(tabId)
        await clearPoison(tabId)
        return 'skipped'
      }

      const trackerAbort = new AbortController()
      let navOutcome: NavigationOutcome | null = null
      const nav = trackNavigation(tabId, {
        abortSignal: trackerAbort.signal,
        onSettled: () => clearFence(tabId, fenceGen),
        onOutcome: (result) => { navOutcome = result },
      })
      let reloadAccepted = false
      try {
        await chrome.tabs.reload(tabId)
        reloadAccepted = true
        await nav
      } finally {
        if (!reloadAccepted) trackerAbort.abort()
        await nav
      }
      // 判据必须是本次导航自己的结局：poisonedTabs 是标签页级共享状态，
      // 恢复流程一开始就往里写了 poison，拿它当导航结果会永远判失败。
      if (navOutcome !== 'complete') {
        throw new BridgeError(ErrorCode.TAB_NOT_READY, `标签页 ${tabId} 恢复导航未能正常收尾`)
      }
      try {
        await retireStaleWriteFences(tabId, staleWriteFences)
      } catch (err) {
        await poisonTabs([tabId])
        throw new BridgeError(
          ErrorCode.TAB_NOT_READY,
          `标签页 ${tabId} 已刷新，但遗留写屏障未能退休`,
          err instanceof Error ? err.message : String(err),
        )
      }
      return 'reloaded'
    })
  } catch (err) {
    const current = await chrome.tabs.get(tabId).catch(() => null)
    const stillManaged = current ? await isManagedTab(current).catch(() => true) : false
    const reason = err instanceof Error ? err.message : String(err)
    if (!current || !stillManaged) {
      poisonedTabs.delete(tabId)
      await clearPoison(tabId).catch(() => {})
    } else {
      // 初始批量 poison 通常仍在；重复落盘用于覆盖 tracker 已清除 poison 的失败时序。
      try {
        await poisonTabs([tabId])
      } catch (poisonErr) {
        await log('error', `恢复受管标签页 ${tabId} 失败且无法建立隔离屏障`).catch(() => {})
        throw new BridgeError(
          ErrorCode.TAB_NOT_READY,
          `标签页 ${tabId} 恢复失败，且隔离屏障未能持久化`,
          `${reason}；${poisonErr instanceof Error ? poisonErr.message : String(poisonErr)}`,
        )
      }
    }
    await log('error', `恢复受管标签页 ${tabId} 失败：${reason}`).catch(() => {})
    return 'failed'
  }
}

export async function dispatch<A extends ActionName>(
  action: A,
  params: ActionParams[A],
  timeoutMs?: number,
  agentId?: string,
  deadlineAt?: number,
): Promise<ActionResult[A]> {
  // 端到端绝对 deadline：上游给了 deadlineAt 就直接用（全链路同一个值），
  // 没给才在这里生成。任何分支都不得自己 Date.now() + 预算另起炉灶。
  const deadline = deadlineAt ?? Date.now() + (timeoutMs ?? 25_000)
  if (Date.now() >= deadline) {
    // 到达时就已经过期：什么都不执行是最安全的回答。
    throw new BridgeError(ErrorCode.TIMEOUT, `动作 ${action} 到达扩展时已超过 deadline，未执行`)
  }

  if (CONTENT_ACTIONS.has(action)) {
    const scoped = params as { tabId?: number; conversation?: string }
    const tabId = await resolveTabId(scoped.tabId, agentId, scoped.conversation, deadline)
    // 留 2 秒余量：页面超时要先于上游触发，错误信息才有机会传回去。
    // 下限不能兜底成一个「无中生有」的预算——那会让已经过期的动作照样发给页面。
    const budgetFor = (ms: number) => Math.max(ms - 2_000, 1_000)
    if (WRITE_ACTIONS.has(action)) {
      // 未传超时也走锁；排队后重新核验所有权、恢复门闩和 poison，
      // 防止解析通过后用户移组或自动恢复插队。
      return withTabLock(tabId, deadline, async (remaining) => {
        await verifyManagedTabReady(tabId)
        return sendToContent(tabId, action, params, budgetFor(remaining), agentId, deadline)
      })
    }
    // 读动作不占锁，但要等正在进行的写动作收尾，再紧贴 sendMessage 二次核验。
    await awaitBarriers([tabQueues.get(tabId), navDrains.get(tabId)], deadline, `动作 ${action} `)
    const remaining = deadline - Date.now()
    if (remaining <= MIN_SAFE_BUDGET_MS) {
      // 等屏障等到超时，页面调用还没发出去，可以确定地报「未执行」。
      throw new BridgeError(ErrorCode.TIMEOUT, `动作 ${action} 等待屏障后已无预算，未发给页面`)
    }
    await verifyManagedTabReady(tabId)
    return sendToContent(tabId, action, params, budgetFor(deadline - Date.now()), agentId, deadline)
  }

  switch (action) {
    case ActionName.SESSION_STATUS:
      return sessionStatus() as Promise<ActionResult[A]>
    case ActionName.TABS_ENSURE:
      return withEnsureLock(
        () => ensureTab(params as ActionParams['tabs.ensure'], agentId, deadline),
      ) as Promise<ActionResult[A]>
    case ActionName.CHAT_NEW:
      return newChat(params as ActionParams['chat.new'], agentId, deadline) as Promise<ActionResult[A]>
    case ActionName.TABS_RELOAD:
      return reloadTab(params as ActionParams['tabs.reload'], agentId, deadline) as Promise<ActionResult[A]>
    case ActionName.TABS_CLEANUP:
      return cleanupTabs(deadline) as Promise<ActionResult[A]>
    case ActionName.PAGE_TEXT:
      return pageText(params as ActionParams['page.text'], agentId, deadline) as Promise<ActionResult[A]>
    case ActionName.PAGE_CLICK:
      return pageClick(params as ActionParams['page.click'], agentId, deadline) as Promise<ActionResult[A]>
    case ActionName.PAGE_QUERY:
      return pageQuery(params as ActionParams['page.query'], agentId, deadline) as Promise<ActionResult[A]>
    default:
      throw new BridgeError(ErrorCode.UNSUPPORTED_ACTION, `未知动作：${action}`)
  }
}

async function sessionStatus(): Promise<ActionResult['session.status']> {
  const tabs = await queryGroupChatTabs()
  return {
    tabs: tabs.map(toTabInfo),
    extensionVersion: chrome.runtime.getManifest().version,
  }
}

async function ensureTab(
  params: ActionParams['tabs.ensure'],
  agentId?: string,
  deadline: number = Date.now() + 60_000,
): Promise<ActionResult['tabs.ensure']> {
  const focus = params.focus ?? false
  assertManagedRecoveryIdle()

  // url 指名了具体会话（带 /c/<id>）：精确按会话 id 查找或新建，
  // 复用 resolveTabId 里已有的逻辑（存活探测、single-flight、命中/新建都会自动归组）。
  // 不带会话 id 的 url（比如首页）不是「恢复某个会话」的语义，落到下面统一处理。
  if (params.url && conversationIdOf(params.url)) {
    const tabId = await resolveTabId(undefined, agentId, params.url, deadline)
    if (Date.now() >= deadline) throw new BridgeError(ErrorCode.TIMEOUT, '预算耗尽，未执行激活')
    await verifyManagedTabReady(tabId)
    if (focus) await chrome.tabs.update(tabId, { active: true })
    await rememberTab(tabId, agentId)
    return managedTabInfo(tabId)
  }

  if (params.reuse !== false) {
    // 分组是共享工作区，组外的标签页（用户自己开的）永远不碰。
    // 优先本 agent 上次用过的那个，避免把任务路由进另一个 agent 正在进行的会话；
    // 没有的话，退化为分组内当前空闲（没有写锁/导航屏障占用）的标签页。
    const remembered = await recallTab(agentId)
    const rememberedTab = remembered !== undefined ? await chrome.tabs.get(remembered).catch(() => null) : null
    const inGroup = rememberedTab?.id !== undefined && (await queryGroupChatTabs()).some((t) => t.id === rememberedTab.id)
    let existing = inGroup ? rememberedTab : null

    let newlyClaimed = false
    if (!existing) {
      const groupTabs = await queryGroupChatTabs()
      const idle = (t: chrome.tabs.Tab) =>
        t.id !== undefined && !hasInflightBarrier(t.id) && !hasQueuedWrite(t.id)
      const ordered = [
        ...groupTabs.filter((t) => t.active && idle(t)),
        ...groupTabs.filter((t) => !t.active && idle(t)),
      ]
      const selected = await claimUnrememberedTab(
        ordered.flatMap((tab) => tab.id === undefined ? [] : [tab.id]),
        agentId,
      )
      existing = selected === undefined ? null : ordered.find((tab) => tab.id === selected) ?? null
      newlyClaimed = existing !== null
    }

    if (existing?.id !== undefined) {
      try {
        if (Date.now() >= deadline) throw new BridgeError(ErrorCode.TIMEOUT, '预算耗尽，未执行激活')
        await verifyManagedTabReady(existing.id)
        if (focus) await chrome.tabs.update(existing.id, { active: true })
        await rememberTab(existing.id, agentId)
        return managedTabInfo(existing.id)
      } catch (err) {
        if (newlyClaimed) await forgetTabIf(existing.id, agentId).catch(() => {})
        throw err
      }
    }
  }

  if (deadline - Date.now() <= 3_000) throw new BridgeError(ErrorCode.TIMEOUT, '预算不足，未创建标签页')
  const newTabId = await createManagedChatTab(NEW_CHAT_URL, focus, deadline)
  // 页面已经创建并归组，路由记忆写失败不该把成功改判成失败（S-01.2）。
  void rememberTab(newTabId, agentId).catch(() => {})
  return managedTabInfo(newTabId)
}

/**
 * 重载标签页：扩展更新后旧页面的 content script 是僵尸（不报错也不响应），
 * 这是唯一不需要动用户手的恢复手段。
 */
async function reloadTab(
  params: ActionParams['tabs.reload'],
  agentId?: string,
  deadline: number = Date.now() + 60_000,
): Promise<ActionResult['tabs.reload']> {
  // reload 是 poison 的恢复动作，豁免检查；fence 落盘 + tracker 都先于 reload。
  const tabId = await resolveTabId(params.tabId, agentId, params.conversation, deadline, true)
  return withTabLock(tabId, deadline, async () => {
    await verifyManagedTabReady(tabId, true)
    const staleWriteFences = await snapshotFenceKeys(tabId, 'write')
    const fenceGen = await persistFence(tabId, 'navigation')
    if (Date.now() >= deadline) {
      await clearFence(tabId, fenceGen)
      throw new BridgeError(ErrorCode.TIMEOUT, '预算耗尽，未执行刷新')
    }
    try {
      await verifyManagedTabReady(tabId, true)
    } catch (err) {
      await clearFence(tabId, fenceGen).catch(() => {})
      throw err
    }

    const trackerAbort = new AbortController()
    let navOutcome: NavigationOutcome | null = null
    const nav = trackNavigation(tabId, {
      abortSignal: trackerAbort.signal,
      onSettled: () => clearFence(tabId, fenceGen),
      onOutcome: (result) => { navOutcome = result },
    })
    let reloadAccepted = false
    try {
      // 最后一项同步检查紧贴 reload，封闭 persistFence/所有权复核之后的恢复插队。
      assertManagedTabReady(tabId, true)
      await chrome.tabs.reload(tabId)
      reloadAccepted = true
      await awaitNavigation(nav, deadline)
    } catch (err) {
      if (reloadAccepted) {
        // 调用方超时但导航仍在继续：遗留写屏障的退休必须挂到 drain 上。
        // 否则它会永久残留，让下一个 worker 启动时再次 poison 这个其实已经刷新好的页面。
        void nav.then(
          async () => {
            if (navOutcome !== 'complete') return
            await retireStaleWriteFences(tabId, staleWriteFences).catch(() => {})
          },
          () => {},
        )
      }
      throw err
    } finally {
      if (!reloadAccepted) {
        trackerAbort.abort()
        await nav
      }
    }
    try {
      await retireStaleWriteFences(tabId, staleWriteFences)
    } catch (err) {
      await poisonTabs([tabId])
      throw new BridgeError(
        ErrorCode.TAB_NOT_READY,
        `标签页 ${tabId} 已刷新，但遗留写屏障未能退休`,
        err instanceof Error ? err.message : String(err),
      )
    }
    void rememberTab(tabId, agentId).catch(() => {})
    return managedTabInfo(tabId)
  })
}

/**
 * reload 是唯一能解除写屏障隔离的动作：页面已经整页重载，旧 content 的未知副作用
 * 随文档一起消失了。退休遗留 write fence 之后才能解除 poison —— 顺序反了的话，
 * 崩溃在中间会留下「没有屏障但仍然可写」的窗口。
 */
async function retireStaleWriteFences(tabId: number, keys: string[]): Promise<void> {
  await clearFenceKeys(keys)
  await clearPoison(tabId)
  poisonedTabs.delete(tabId)
}

/**
 * 智能整理 Agent Bridge 分组：
 * 1. 空白新会话页（从没发过消息）——直接关；
 * 2. 同一会话多个标签页——探测后保留能响应的那个，其余关；
 * 3. 正在执行动作的、被某个 agent 记为在用的——一律不碰。
 */
async function cleanupTabs(
  deadline: number = Date.now() + 25_000,
): Promise<ActionResult['tabs.cleanup']> {
  if (isManagedRecoveryActive()) {
    throw new BridgeError(ErrorCode.TAB_NOT_READY, '受管标签页正在执行或等待扩展更新恢复，暂不整理')
  }

  const outOfTime = (): boolean => deadline - Date.now() <= 0
  // 日志只记录汇总数量，不暴露 tabId、会话 id 或页面标题。
  const step = (name: string) => log('info', `cleanup: ${name}`).catch(() => {})
  await step('start')
  if (outOfTime()) throw new BridgeError(ErrorCode.TIMEOUT, '整理分组到达时已超过 deadline，未处理任何页面')
  const groups = await queryManagedGroups()
  await step(`groups=${groups.length}`)
  if (groups.length === 0) return { closedBlank: 0, closedDuplicate: 0, kept: [], skippedBusy: 0 }

  let remembered = await allRememberedTabs()
  await step(`remembered=${remembered.size}`)
  let closedBlank = 0
  let closedDuplicate = 0
  let unknownClosures = 0
  let skippedBusy = 0
  let timedOut = false
  const kept: TabInfo[] = []
  const busyIds = new Set<number>()

  const noteBusy = (tabId: number): void => {
    if (busyIds.has(tabId)) return
    busyIds.add(tabId)
    skippedBusy += 1
  }
  /** 已探测到 generating/loading 的页面必须和持锁页面一样受保护，不能只在统计里体现。 */
  const isBusy = (tabId: number): boolean =>
    busyIds.has(tabId) || hasInflightBarrier(tabId) || hasQueuedWrite(tabId)

  /**
   * 删除是不可取消的副作用：先持久化导航 fence，再进入 per-tab 队列。
   * remove 一旦发出，deadline 到期只能返回 OUTCOME_UNKNOWN；tracker 会继续等待
   * onRemoved，并在标签页确实关闭后退休 fence。
   *
   * expectConversation：去重路径必须复核页面仍属于那个会话——排队/探测期间用户
   * 可能把它导航到别的会话，此时它已不是重复页，删掉就是误删。
   */
  const removeManagedTab = (tabId: number, expectConversation?: string): Promise<boolean> =>
    withTabLock(tabId, deadline, async () => {
      const removable = async (tab: chrome.tabs.Tab | null): Promise<boolean> => {
        if (!tab || !isChatUrl(tab.url) || tab.active) return false
        if (expectConversation !== undefined && conversationIdOf(tab.url) !== expectConversation) return false
        // 这里只看探测得出的忙碌集合：写/导航屏障已由 withTabLock 等过，而 hasQueuedWrite
        // 此刻一定命中我们自己刚注册的队列项。
        if (busyIds.has(tabId)) return false
        remembered = await allRememberedTabs()
        if (remembered.has(tabId)) return false
        return isManagedTab(tab)
      }

      if (!(await removable(await chrome.tabs.get(tabId).catch(() => null)))) return false

      const fenceGen = await persistFence(tabId, 'navigation')
      let trackerAbort: AbortController | undefined
      let nav: Promise<void> | undefined
      let removeIssued = false
      try {
        if (deadline - Date.now() <= MIN_SAFE_BUDGET_MS) {
          throw new BridgeError(ErrorCode.TIMEOUT, '关闭标签页的剩余预算不足，未执行删除')
        }

        // fence 落盘期间 remembered、激活状态和所有权都可能变化，副作用前必须重读。
        // 复核顺序保证最后一次异步读取（isManagedTab）之后不再有新的状态判断。
        if (!(await removable(await chrome.tabs.get(tabId).catch(() => null)))) {
          await clearFence(tabId, fenceGen)
          return false
        }

        trackerAbort = new AbortController()
        nav = trackNavigation(tabId, {
          abortSignal: trackerAbort.signal,
          onSettled: () => clearFence(tabId, fenceGen),
        })

        // 最后一组门闩全是同步的，必须紧贴 remove；之后任何超时都不能再声称“未执行”。
        // tracker 撤销后由 onSettled 退休本代 fence。
        if (busyIds.has(tabId)) {
          trackerAbort.abort()
          await nav.catch(() => {})
          return false
        }
        assertManagedTabReady(tabId)
        const removal = chrome.tabs.remove(tabId)
        removeIssued = true
        const removalFailure = removal.then(
          () => new Promise<never>(() => {}),
          (err: unknown) => Promise.reject(new BridgeError(
            ErrorCode.OUTCOME_UNKNOWN,
            '关闭请求已发给浏览器但返回失败，标签页是否已关闭未知；请先核对分组状态',
            err instanceof Error ? err.message : String(err),
          )),
        )
        await Promise.race([awaitNavigation(nav, deadline), removalFailure])
        return true
      } catch (err) {
        if (!removeIssued) {
          trackerAbort?.abort()
          if (nav) await nav.catch(() => {})
          else await clearFence(tabId, fenceGen).catch(async () => poisonTabs([tabId]).catch(() => {}))
        }
        throw err
      }
    })

  const isBlankChat = (url: string | undefined): boolean => {
    if (!isChatUrl(url)) return false
    try {
      const parsed = new URL(url!)
      return parsed.pathname === '/' && parsed.search.length === 0 && parsed.hash.length === 0
    } catch {
      return false
    }
  }

  // 受管组可能被用户误拖入其他站点；整理只能处理 ChatGPT URL。
  // 会话去重必须跨全部受管组做——同一会话在两个窗口各开一个时，按组分桶会看不见重复。
  const managedTabs: chrome.tabs.Tab[] = []
  for (const group of groups) {
    for (const tab of await chrome.tabs.query({ groupId: group.id })) {
      if (isChatUrl(tab.url)) managedTabs.push(tab)
    }
  }

  // 1. 空白新会话页
  for (const tab of managedTabs) {
    if (outOfTime()) {
      timedOut = true
      break
    }
    if (tab.id === undefined || !isBlankChat(tab.url)) continue
    if (isBusy(tab.id)) {
      noteBusy(tab.id)
      continue
    }
    if (tab.active || remembered.has(tab.id)) continue
    try {
      if (await removeManagedTab(tab.id)) closedBlank += 1
    } catch (err) {
      if (err instanceof BridgeError && err.code === ErrorCode.TIMEOUT) {
        timedOut = true
        break
      }
      if (err instanceof BridgeError && err.code === ErrorCode.OUTCOME_UNKNOWN) {
        unknownClosures += 1
        continue
      }
      throw err
    }
  }

  // 2. 同会话去重
  const byConv = new Map<string, chrome.tabs.Tab[]>()
  for (const tab of managedTabs) {
    const convId = conversationIdOf(tab.url)
    if (!convId) continue
    const list = byConv.get(convId) ?? []
    list.push(tab)
    byConv.set(convId, list)
  }

  for (const [convId, convTabs] of byConv) {
    if (timedOut) break
    if (convTabs.length < 2) continue
    const statuses = new Map<number, ActionResult['chat.status']>()
    /** 补注入都做不到的副本：渲染进程已经没了（浏览器冻结/丢弃），不是「忙」。 */
    const deadIds = new Set<number>()
    for (const tab of convTabs) {
      if (tab.id === undefined) continue
      if (isBusy(tab.id)) {
        noteBusy(tab.id)
        continue
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        timedOut = true
        break
      }
      try {
        await verifyManagedTabReady(tab.id)
        const status = await sendToContent(
          tab.id,
          ActionName.CHAT_STATUS,
          {},
          Math.min(10_000, remaining),
          undefined,
          deadline,
          false,
        )
        statuses.set(tab.id, status)
        if (status.state === ChatState.GENERATING || status.state === ChatState.LOADING) {
          noteBusy(tab.id)
        }
      } catch (err) {
        if (err instanceof BridgeError && err.code === ErrorCode.TAB_NOT_READY) {
          // 区分两种「读不到」：注入都失败说明渲染进程没了，页面里不可能还有
          // 未提交的内容；单纯没响应可能只是被后台节流（F-05 的教训），必须保护。
          if (hasRecentInjectionFailure(tab.id)) deadIds.add(tab.id)
          else noteBusy(tab.id)
        }
        // 无响应本身不是删除许可：后面仍会保留 remembered 或列表中的首个候选。
      }
    }
    if (timedOut) break

    remembered = await allRememberedTabs()
    const keeper =
      convTabs.find((tab) => tab.id !== undefined && statuses.get(tab.id)?.state === ChatState.GENERATING)
      ?? convTabs.find((tab) => tab.id !== undefined && statuses.has(tab.id))
      ?? convTabs.find((tab) => tab.id !== undefined && remembered.has(tab.id))
      ?? convTabs[0]

    // 只有在同一会话已经有一个确认存活的 keeper 时，才允许关掉冻死的副本：
    // 内容都在服务端，存活副本已经能完整代表这个会话，死副本留着只会每次白吃探测预算。
    const keeperAlive = keeper?.id !== undefined && statuses.has(keeper.id)

    for (const tab of convTabs) {
      if (tab === keeper || tab.id === undefined) continue
      if (outOfTime()) {
        timedOut = true
        break
      }
      if (deadIds.has(tab.id) && !keeperAlive) {
        noteBusy(tab.id)
        continue
      }
      if (isBusy(tab.id)) {
        noteBusy(tab.id)
        continue
      }
      remembered = await allRememberedTabs()
      if (tab.active || remembered.has(tab.id)) continue
      try {
        if (await removeManagedTab(tab.id, convId)) closedDuplicate += 1
      } catch (err) {
        if (err instanceof BridgeError && err.code === ErrorCode.TIMEOUT) {
          timedOut = true
          break
        }
        if (err instanceof BridgeError && err.code === ErrorCode.OUTCOME_UNKNOWN) {
          unknownClosures += 1
          continue
        }
        throw err
      }
    }
  }

  for (const group of groups) {
    if (outOfTime()) {
      timedOut = true
      break
    }
    for (const tab of await chrome.tabs.query({ groupId: group.id })) {
      if (outOfTime()) {
        timedOut = true
        break
      }
      // 不把误拖入受管组的其他站点，或已发生所有权变化的页面暴露给 popup。
      if (isChatUrl(tab.url) && await isManagedTab(tab)) kept.push(toTabInfo(tab))
    }
  }

  await step(`done closed=${closedBlank + closedDuplicate} unknown=${unknownClosures} busy=${skippedBusy} timedOut=${timedOut}`)
  // 已经关掉的页面不可逆：预算耗尽只报告「后续页面未处理」，不能把整个动作判成失败。
  const result = unknownClosures > 0
    ? { closedBlank, closedDuplicate, unknownClosures, kept, skippedBusy }
    : { closedBlank, closedDuplicate, kept, skippedBusy }
  return timedOut ? { ...result, timedOut: true } : result
}

/**
 * 开新会话走整页导航而不是点页面上的「新聊天」按钮：
 * prompt 要求任务之间上下文互不污染，整页加载能确保没有残留的草稿或附件。
 *
 * 多 agent 共用一个扩展时，「最近使用的标签页」可能正被别的任务占用，
 * 所以没显式给 tabId 时一律新开标签页，让调用方拿到属于自己的那个。
 */
async function newChat(
  params: ActionParams['chat.new'],
  agentId?: string,
  deadline: number = Date.now() + 60_000,
): Promise<ActionResult['chat.new']> {
  if (params.tabId === undefined && params.conversation === undefined) {
    if (deadline - Date.now() <= 3_000) throw new BridgeError(ErrorCode.TIMEOUT, '预算不足，未创建标签页')
    const newTabId = await createManagedChatTab(NEW_CHAT_URL, false, deadline)
    void rememberTab(newTabId, agentId).catch(() => {})
    return managedTabInfo(newTabId)
  }

  // 指定 tabId/conversation 的导航是写动作，必须先统一走受管解析，再进入标签页锁。
  const tabId = await resolveTabId(params.tabId, agentId, params.conversation, deadline)
  return withTabLock(tabId, deadline, async () => {
    await verifyManagedTabReady(tabId)
    const fenceGen = await persistFence(tabId, 'navigation')
    if (Date.now() >= deadline) {
      await clearFence(tabId, fenceGen)
      throw new BridgeError(ErrorCode.TIMEOUT, '预算耗尽，未执行新会话导航')
    }
    try {
      // fence 落盘期间用户可能把页面移出受管分组；导航前必须重新核验所有权，
      // 只做同步门闩检查发现不了移组。
      await verifyManagedTabReady(tabId)
    } catch (err) {
      await clearFence(tabId, fenceGen).catch(() => {})
      throw err
    }

    const trackerAbort = new AbortController()
    const nav = trackNavigation(tabId, {
      abortSignal: trackerAbort.signal,
      onSettled: () => clearFence(tabId, fenceGen),
    })
    let updateAccepted = false
    try {
      // persistFence 期间恢复可能开始，导航前再做最后一次同步复核。
      assertManagedTabReady(tabId)
      await chrome.tabs.update(tabId, { url: NEW_CHAT_URL })
      updateAccepted = true
      await awaitNavigation(nav, deadline)
    } finally {
      if (!updateAccepted) trackerAbort.abort()
      if (!updateAccepted) await nav
    }
    void rememberTab(tabId, agentId).catch(() => {})
    return managedTabInfo(tabId)
  })
}

/* -------------------------------------------------------------------------- */
/* 通用页面动作                                                                */
/* -------------------------------------------------------------------------- */

/** 通用动作可能作用于任意站点，用的是可选权限，没授权时给出能自救的提示。 */
async function assertHostPermission(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId)
  if (!tab.url) throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${tabId} 没有 url`)
  let origin: string
  try {
    origin = `${new URL(tab.url).origin}/*`
  } catch {
    throw new BridgeError(ErrorCode.BAD_PARAMS, `无法解析标签页地址：${tab.url}`)
  }
  const granted = await chrome.permissions.contains({ origins: [origin] })
  if (!granted) {
    throw new BridgeError(
      ErrorCode.BAD_PARAMS,
      `没有 ${origin} 的访问权限，请在扩展 popup 里点「授予全站权限」后重试`,
    )
  }
}

async function verifyPageTarget(tabId: number, managed: boolean): Promise<void> {
  const current = await chrome.tabs.get(tabId).catch(() => null)
  if (!current) throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${tabId} 不存在`)

  if (isChatUrl(current.url)) {
    if (!managed) {
      throw new BridgeError(
        ErrorCode.NO_TAB,
        `通用页面标签页 ${tabId} 已导航到 ChatGPT，拒绝沿用旧的非受管授权继续 page.*`,
      )
    }
    if (!(await isManagedTab(current))) {
      throw new BridgeError(
        ErrorCode.NO_TAB,
        `标签页 ${tabId} 已导航成组外私人 ChatGPT 页面，拒绝继续 page.*`,
      )
    }
  } else if (managed) {
    throw new BridgeError(ErrorCode.NO_TAB, `受管 ChatGPT 标签页 ${tabId} 已导航到其他站点`)
  }

  // 最后一个同步门闩必须紧贴调用方的 executeScript。
  assertPageTabReady(tabId, managed)
}

async function awaitReadResult<T>(
  raw: Promise<T>,
  deadline: number,
  label: string,
): Promise<T> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new BridgeError(ErrorCode.TIMEOUT, `${label} 超过 deadline，未返回结果`)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BridgeError(ErrorCode.TIMEOUT, `${label} 超过 deadline，未返回结果`)),
      remaining,
    )
  })
  try {
    return await Promise.race([raw, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function pageText(
  params: ActionParams['page.text'],
  agentId?: string,
  deadline: number = Date.now() + 25_000,
): Promise<ActionResult['page.text']> {
  const { tabId, managed } = await resolvePageTab(params.tabId, agentId, params.conversation, deadline)
  return withTabLock(tabId, deadline, async () => {
    // 读动作也进入 per-tab 队列，保证不会与旧写入或导航 drain 交叠。
    await assertHostPermission(tabId)
    await verifyPageTarget(tabId, managed)
    const maxChars = params.maxChars ?? 20_000
    assertPageTabReady(tabId, managed)
    const raw = chrome.scripting.executeScript({
      target: { tabId },
      // 注入函数会被序列化后在页面里执行，必须完全自包含，只能通过 args 拿外部值。
      func: (selector: string | null, limit: number) => {
        try {
          const root = selector ? document.querySelector(selector) : document.body
          if (!root) return { text: '', truncated: false, missing: true, invalid: false }
          const text = (root as HTMLElement).innerText ?? root.textContent ?? ''
          return { text: text.slice(0, limit), truncated: text.length > limit, missing: false, invalid: false }
        } catch {
          return { text: '', truncated: false, missing: false, invalid: true }
        }
      },
      args: [params.selector ?? null, maxChars],
    })
    const [injection] = await awaitReadResult(raw, deadline, 'page.text')
    const value = injection?.result as {
      text: string
      truncated: boolean
      missing: boolean
      invalid: boolean
    } | undefined
    if (!value) throw new BridgeError(ErrorCode.INTERNAL, 'page.text 没有拿到注入结果')
    if (value.invalid) throw new BridgeError(ErrorCode.BAD_PARAMS, `选择器格式不合法：${params.selector}`)
    if (value.missing) {
      throw new BridgeError(ErrorCode.ELEMENT_NOT_FOUND, `选择器没有命中任何元素：${params.selector}`)
    }
    return { text: value.text, truncated: value.truncated }
  })
}

async function pageQuery(
  params: ActionParams['page.query'],
  agentId?: string,
  deadline: number = Date.now() + 25_000,
): Promise<ActionResult['page.query']> {
  const { tabId, managed } = await resolvePageTab(params.tabId, agentId, params.conversation, deadline)
  return withTabLock(tabId, deadline, async () => {
    await assertHostPermission(tabId)
    await verifyPageTarget(tabId, managed)
    assertPageTabReady(tabId, managed)
    const raw = chrome.scripting.executeScript({
      target: { tabId },
      func: (selector: string, limit: number) => {
        try {
          const matches = Array.from(document.querySelectorAll(selector))
          const unique = (candidate: string): boolean => {
            try {
              return document.querySelectorAll(candidate).length === 1
            } catch {
              return false
            }
          }
          const attributeSelector = (name: string, value: string): string =>
            `[${name}=${JSON.stringify(value)}]`
          const pathSelector = (element: Element): string => {
            const parts: string[] = []
            let current: Element | null = element
            while (current && current !== document.documentElement) {
              const tag = current.tagName.toLowerCase()
              const parent: Element | null = current.parentElement
              if (!parent) break
              const siblings = Array.from(parent.children).filter((child) => child.tagName === current!.tagName)
              const position = siblings.indexOf(current) + 1
              parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${position})` : tag)
              const candidate = parts.join(' > ')
              if (unique(candidate)) return candidate
              current = parent
            }
            parts.unshift('html')
            return parts.join(' > ')
          }

          const elements = matches.slice(0, limit).map((el) => {
            const testId = el.getAttribute('data-testid') ?? undefined
            const ariaLabel = el.getAttribute('aria-label') ?? undefined
            const idSelector = el.id ? `#${CSS.escape(el.id)}` : undefined
            const testSelector = testId ? attributeSelector('data-testid', testId) : undefined
            const ariaSelector = ariaLabel ? attributeSelector('aria-label', ariaLabel) : undefined
            const stable =
              (idSelector && unique(idSelector) ? idSelector : undefined)
              ?? (testSelector && unique(testSelector) ? testSelector : undefined)
              ?? (ariaSelector && unique(ariaSelector) ? ariaSelector : undefined)
              ?? (matches.length === 1 ? selector : pathSelector(el))
            return {
              tag: el.tagName.toLowerCase(),
              text: ((el as HTMLElement).innerText ?? el.textContent ?? '').trim().slice(0, 120),
              id: el.id || undefined,
              testId,
              ariaLabel,
              className: typeof el.className === 'string' ? el.className.slice(0, 120) : undefined,
              selector: stable,
            }
          })
          return { elements }
        } catch {
          return { elements: null }
        }
      },
      args: [params.selector, params.limit ?? 30],
    })

    const [injection] = await awaitReadResult(raw, deadline, 'page.query')
    const value = injection?.result as {
      elements: ActionResult['page.query']['elements'] | null
    } | undefined
    if (!value) throw new BridgeError(ErrorCode.INTERNAL, 'page.query 没有拿到注入结果')
    if (value.elements === null) throw new BridgeError(ErrorCode.BAD_PARAMS, `选择器格式不合法：${params.selector}`)
    return { count: value.elements.length, elements: value.elements }
  })
}

type PageClickInjectionResult =
  | 'clicked'
  | 'clicked-after-deadline'
  | 'expired-before-click'
  | 'missing'
  | 'invalid-selector'

async function pageClick(
  params: ActionParams['page.click'],
  agentId?: string,
  deadline: number = Date.now() + 30_000,
): Promise<ActionResult['page.click']> {
  const { tabId, managed } = await resolvePageTab(params.tabId, agentId, params.conversation, deadline)
  return withTabLock(tabId, deadline, async () => {
    await assertHostPermission(tabId)
    await verifyPageTarget(tabId, managed)

    let writeGen: number
    try {
      writeGen = await persistFence(tabId, 'write')
    } catch (err) {
      throw new BridgeError(
        ErrorCode.INTERNAL,
        'page.click 写屏障未能持久化，按安全策略未执行点击',
        err instanceof Error ? err.message : String(err),
      )
    }

    let navGen: number
    try {
      navGen = await persistFence(tabId, 'navigation')
    } catch (err) {
      await clearFence(tabId, writeGen).catch(() => poisonTabs([tabId]).catch(() => {}))
      throw new BridgeError(
        ErrorCode.INTERNAL,
        'page.click 导航屏障未能持久化，按安全策略未执行点击',
        err instanceof Error ? err.message : String(err),
      )
    }

    const trackerAbort = new AbortController()
    const nav = trackNavigation(tabId, {
      abortSignal: trackerAbort.signal,
      onSettled: () => clearFence(tabId, navGen),
    })
    const abortNavigation = async (): Promise<void> => {
      trackerAbort.abort()
      await nav.catch(() => {})
    }

    let raw: Promise<chrome.scripting.InjectionResult<PageClickInjectionResult>[]> | undefined
    try {
      // 两次 fence 落盘期间页面可能换站或失去权限，副作用前完整重验。
      await assertHostPermission(tabId)
      await verifyPageTarget(tabId, managed)
      if (Date.now() >= deadline) {
        await clearSettledWriteFence(tabId, writeGen, ActionName.PAGE_CLICK)
        await abortNavigation()
        throw new BridgeError(ErrorCode.TIMEOUT, 'page.click 超过 deadline，点击未执行')
      }

      assertPageTabReady(tabId, managed)
      raw = chrome.scripting.executeScript({
        target: { tabId },
        func: (selector: string, deadlineAt: number): PageClickInjectionResult => {
          // 脚本被调度不等于已执行：主线程繁忙时可能在 deadline 后才运行。
          if (Date.now() >= deadlineAt) return 'expired-before-click'
          let el: Element | null
          try {
            el = document.querySelector(selector)
          } catch {
            return 'invalid-selector'
          }
          if (!el) return 'missing'
          const target = el
          target.scrollIntoView({ block: 'center' })
          if (Date.now() >= deadlineAt) return 'expired-before-click'

          const rect = target.getBoundingClientRect()
          const init: PointerEventInit = {
            bubbles: true,
            cancelable: true,
            view: window,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          }
          // page.query 能返回 SVG 等没有 HTMLElement.click() 的元素；原生方法必须在
          // 派发任何 pointer 事件之前就选好，否则会「先产生副作用再抛 TypeError」。
          const native = (target as Partial<HTMLElement>).click
          // pointerdown 是第一个不可安全重试的副作用。开始后即使跨 deadline，
          // 也完成整组事件，避免把控件留在半按下状态，再由后台返回 OUTCOME_UNKNOWN。
          target.dispatchEvent(new PointerEvent('pointerdown', init))
          target.dispatchEvent(new MouseEvent('mousedown', init))
          target.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }))
          target.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }))
          if (typeof native === 'function') native.call(target)
          else target.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0, detail: 1 }))
          return Date.now() >= deadlineAt ? 'clicked-after-deadline' : 'clicked'
        },
        args: [params.selector, deadline],
      })

      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        registerWriteDrain(tabId, writeGen, raw)
        throw new BridgeError(
          ErrorCode.OUTCOME_UNKNOWN,
          'page.click 已提交到页面但超过 deadline，是否点击未知；请先核对页面状态',
        )
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BridgeError(
          ErrorCode.OUTCOME_UNKNOWN,
          'page.click 已提交到页面但在 deadline 内没有返回，是否点击未知；请先核对页面状态',
        )), remaining)
      })

      let injections: chrome.scripting.InjectionResult<PageClickInjectionResult>[]
      try {
        injections = await Promise.race([raw, timeout])
      } catch (err) {
        if (err instanceof BridgeError && err.code === ErrorCode.OUTCOME_UNKNOWN) {
          registerWriteDrain(tabId, writeGen, raw)
          throw err
        }
        registerWriteDrain(tabId, writeGen, raw)
        throw new BridgeError(
          ErrorCode.OUTCOME_UNKNOWN,
          'page.click 已提交到页面但执行上下文异常，是否点击未知；请先核对页面状态',
          err instanceof Error ? err.message : String(err),
        )
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }

      const result = injections[0]?.result as PageClickInjectionResult | undefined
      if (!result) {
        registerWriteDrain(tabId, writeGen, raw)
        throw new BridgeError(ErrorCode.OUTCOME_UNKNOWN, 'page.click 没有返回执行结果，是否点击未知')
      }

      if (result === 'invalid-selector') {
        await clearSettledWriteFence(tabId, writeGen, ActionName.PAGE_CLICK)
        await abortNavigation()
        throw new BridgeError(ErrorCode.BAD_PARAMS, `选择器格式不合法：${params.selector}`)
      }
      if (result === 'missing') {
        await clearSettledWriteFence(tabId, writeGen, ActionName.PAGE_CLICK)
        await abortNavigation()
        throw new BridgeError(ErrorCode.ELEMENT_NOT_FOUND, `选择器没有命中可点击元素：${params.selector}`)
      }
      if (result === 'expired-before-click') {
        await clearSettledWriteFence(tabId, writeGen, ActionName.PAGE_CLICK)
        await abortNavigation()
        throw new BridgeError(ErrorCode.TIMEOUT, '超过 deadline，点击未执行')
      }
      if (result === 'clicked-after-deadline') {
        registerWriteDrain(tabId, writeGen, raw)
        throw new BridgeError(
          ErrorCode.OUTCOME_UNKNOWN,
          'pointer 事件已执行并跨过 deadline，点击结果未知；请先核对页面状态',
        )
      }
      await clearSettledWriteFence(tabId, writeGen, ActionName.PAGE_CLICK)
      return { clicked: true }
    } catch (err) {
      if (!raw) {
        await clearFence(tabId, writeGen).catch(() => poisonTabs([tabId]).catch(() => {}))
        await abortNavigation()
      }
      throw err
    }
  })
}
