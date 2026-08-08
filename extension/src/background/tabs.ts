import { ActionName, ErrorCode, WRITE_ACTION_NAMES } from '../shared/protocol'
import type { ActionParams, ActionResult, ContentRequest, ContentResponse, TabInfo } from '../shared/protocol'
import { BridgeError } from '../shared/errors'
import { log, recallTab, rememberTab } from './settings'

export const CHATGPT_PATTERNS = ['https://chatgpt.com/*', 'https://chat.openai.com/*']
export const NEW_CHAT_URL = 'https://chatgpt.com/'

/* ------------------------------ 标签页分组 ------------------------------ */

export const GROUP_TITLE = 'Agent Bridge'
const GROUP_COLOR = 'green' as chrome.tabGroups.Color
const MANAGED_GROUPS_KEY = 'managedGroups'

interface ManagedGroupRecord {
  groupId: number
  /** 绑定分组所有权的已知标签页。ID 只在当前浏览器会话内有效。 */
  tabIds: number[]
}

type ManagedGroups = Record<string, ManagedGroupRecord>

/**
 * 分组操作全局串行。「校验所有权记录、失效后重建并更新映射」是复合操作，
 * 并发执行会重复建组或把不同窗口的映射互相覆盖。
 */
let groupQueue: Promise<unknown> = Promise.resolve()

function withGroupLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = groupQueue.then(fn, fn)
  groupQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

function normalizeManagedGroups(value: unknown): ManagedGroups {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const normalized: ManagedGroups = {}
  for (const [windowKey, rawRecord] of Object.entries(value)) {
    const windowId = Number(windowKey)
    if (!Number.isInteger(windowId) || windowId < 0) continue
    if (typeof rawRecord !== 'object' || rawRecord === null || Array.isArray(rawRecord)) continue
    const record = rawRecord as Partial<ManagedGroupRecord>
    if (typeof record.groupId !== 'number' || !Number.isInteger(record.groupId) || record.groupId < 0) continue
    if (!Array.isArray(record.tabIds)) continue
    const tabIds = [...new Set(record.tabIds.filter((id): id is number => Number.isInteger(id) && id >= 0))]
    if (tabIds.length === 0) continue
    normalized[String(windowId)] = { groupId: record.groupId, tabIds }
  }
  return normalized
}

async function loadManagedGroups(): Promise<ManagedGroups> {
  const stored = await chrome.storage.local.get(MANAGED_GROUPS_KEY)
  return normalizeManagedGroups(stored[MANAGED_GROUPS_KEY])
}

async function saveManagedGroups(groups: ManagedGroups): Promise<void> {
  await chrome.storage.local.set({ [MANAGED_GROUPS_KEY]: groups })
}

async function getTabGroup(groupId: number): Promise<chrome.tabGroups.TabGroup | null> {
  return chrome.tabGroups.get(groupId).catch(() => null)
}

function sameTabIds(left: number[], right: number[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

async function validateManagedRecordLocked(
  managed: ManagedGroups,
  windowKey: string,
): Promise<{ group: chrome.tabGroups.TabGroup; currentIds: number[]; changed: boolean } | null> {
  const record = managed[windowKey]
  if (!record) return null

  const windowId = Number(windowKey)
  const group = await getTabGroup(record.groupId)
  if (!group || group.windowId !== windowId) {
    delete managed[windowKey]
    return null
  }

  const tabs = await chrome.tabs.query({ groupId: group.id })
  const currentIds = tabs
    .filter((tab): tab is chrome.tabs.Tab & { id: number } => tab.windowId === windowId && tab.id !== undefined)
    .map((tab) => tab.id)
    .sort((a, b) => a - b)
  const tracked = new Set(record.tabIds)
  if (!currentIds.some((id) => tracked.has(id))) {
    // windowId/groupId 只在浏览器会话内唯一。浏览器重启后即使数字被复用，
    // 没有已知 tabId 交集也绝不把碰巧同号的用户分组认作受管组。
    delete managed[windowKey]
    return null
  }

  const previousIds = [...record.tabIds].sort((a, b) => a - b)
  const changed = !sameTabIds(previousIds, currentIds)
  if (changed) record.tabIds = currentIds
  return { group, currentIds, changed }
}

async function queryManagedGroupsLocked(): Promise<chrome.tabGroups.TabGroup[]> {
  const managed = await loadManagedGroups()
  const groups: chrome.tabGroups.TabGroup[] = []
  let changed = false

  for (const windowKey of Object.keys(managed)) {
    const before = managed[windowKey]
    const validated = await validateManagedRecordLocked(managed, windowKey)
    if (!validated) {
      if (before) changed = true
      continue
    }
    groups.push(validated.group)
    changed ||= validated.changed
  }

  if (changed) await saveManagedGroups(managed)
  return groups
}

/**
 * 所有权只认持久化记录及其已知 tabId 绑定，不按标题枚举或回填。
 * 标题相同的用户分组不会被自动接管。
 */
export function queryManagedGroups(): Promise<chrome.tabGroups.TabGroup[]> {
  return withGroupLock(queryManagedGroupsLocked)
}

export function isManagedTab(tab: chrome.tabs.Tab): Promise<boolean> {
  const tabId = tab.id
  const groupId = tab.groupId
  if (tabId === undefined || groupId === undefined || groupId < 0) return Promise.resolve(false)

  return withGroupLock(async () => {
    const managed = await loadManagedGroups()
    const windowKey = String(tab.windowId)
    const before = managed[windowKey]
    const validated = await validateManagedRecordLocked(managed, windowKey)
    if (!validated) {
      if (before) await saveManagedGroups(managed)
      return false
    }
    if (validated.changed) await saveManagedGroups(managed)
    if (validated.group.id !== groupId || !validated.currentIds.includes(tabId)) return false

    // 调用方传入的 Tab 可能是 await 之前的旧快照；最终重新读取目标页本身，
    // 不能因为同组另一个 tab 仍在就把已移组的目标页误认成受管页。
    const current = await chrome.tabs.get(tabId).catch(() => null)
    return current?.windowId === validated.group.windowId && current.groupId === validated.group.id
  })
}

/**
 * 请浏览器不要自动丢弃这个标签页。
 *
 * 受管标签页是 Agent Bridge 的工作区，随时可能被后台驱动。Edge 默认开启「睡眠标签页」，
 * 会冻结后台标签页的渲染进程——实测那种状态下 `chrome.scripting.executeScript` 永不返回，
 * 页面既读不了也救不回来（刷新也没用，只有用户手动切到前台才恢复）。
 *
 * best-effort：这个 API 未必覆盖所有浏览器的冻结策略，失败也绝不能影响归组本身。
 * 真正彻底的办法仍是让用户把 chatgpt.com 加入浏览器的「永不休眠」名单。
 */
async function keepTabAwake(tabId: number): Promise<void> {
  await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {})
}

async function recordGroupTabsLocked(managed: ManagedGroups, group: chrome.tabGroups.TabGroup): Promise<void> {
  const tabs = await chrome.tabs.query({ groupId: group.id })
  const tabIds = tabs
    .filter((tab): tab is chrome.tabs.Tab & { id: number } => tab.windowId === group.windowId && tab.id !== undefined)
    .map((tab) => tab.id)
    .sort((a, b) => a - b)
  if (tabIds.length === 0) throw new BridgeError(ErrorCode.INTERNAL, `分组 ${group.id} 中没有可记录的标签页`)
  managed[String(group.windowId)] = { groupId: group.id, tabIds }
  await saveManagedGroups(managed)
  // 归组即纳入工作区：顺手请浏览器别把它们冻掉。
  await Promise.all(tabIds.map((tabId) => keepTabAwake(tabId)))
}

/**
 * 首次升级时没有旧版所有权记录。若调用方精确指名的目标恰好是旧绿色同名分组里的
 * 唯一标签页，接管这个单页分组不会波及其他页面，可安全建立第一条记录。
 */
async function adoptSingletonLegacyGroupLocked(
  tab: chrome.tabs.Tab & { id: number },
  managed: ManagedGroups,
): Promise<boolean> {
  const groupId = tab.groupId
  if (groupId === undefined || groupId < 0) return false
  const group = await getTabGroup(groupId)
  if (!group || group.windowId !== tab.windowId || group.title !== GROUP_TITLE || group.color !== GROUP_COLOR) return false
  const tabs = await chrome.tabs.query({ groupId })
  if (tabs.length !== 1 || tabs[0]?.id !== tab.id) return false
  await recordGroupTabsLocked(managed, group)
  return true
}

/**
 * 把 MCP 创建或按 conversation 精确指名的标签页收进受管分组。
 * 已有受管分组就复用；没有则新建。归组错误不会被吞掉。
 */
export async function assignToGroup(tabId: number): Promise<void> {
  assertManagedRecoveryIdle()
  return withGroupLock(async () => {
    // 等待 groupQueue 期间恢复可能已开始；真正读取/修改分组前再复核。
    assertManagedRecoveryIdle()
    const found = await chrome.tabs.get(tabId).catch(() => null)
    if (!found || found.id === undefined) throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${tabId} 不存在`)
    const tab: chrome.tabs.Tab & { id: number } = { ...found, id: found.id }

    const managed = await loadManagedGroups()
    const windowKey = String(tab.windowId)
    // 归组一旦生效就产生了用户可见的副作用；后续任何一步失败都必须把标签页放回原处，
    // 否则会留下「在受管组里、却没有所有权记录」的孤儿页（谁都不管，也无法路由）。
    const priorGroupId = tab.groupId
    const existing = await validateManagedRecordLocked(managed, windowKey)
    if (existing) {
      let moved = false
      try {
        await chrome.tabs.group({ tabIds: tabId, groupId: existing.group.id })
        moved = true
      } catch (err) {
        const current = await getTabGroup(existing.group.id)
        if (current?.windowId === tab.windowId) throw err
        delete managed[windowKey]
      }
      const grouped = await chrome.tabs.get(tabId)
      if (grouped.groupId === existing.group.id) {
        try {
          await recordGroupTabsLocked(managed, existing.group)
        } catch (err) {
          if (moved) await restoreTabGrouping(tabId, priorGroupId).catch(() => {})
          throw err
        }
        return
      }
    }

    if (await adoptSingletonLegacyGroupLocked(tab, managed)) return

    const groupId = await chrome.tabs.group({ tabIds: tabId })
    try {
      const group = await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR })
      if (!group) throw new BridgeError(ErrorCode.INTERNAL, `无法读取新建分组 ${groupId}`)
      const grouped = await chrome.tabs.get(tabId)
      if (grouped.groupId !== groupId || grouped.windowId !== group.windowId) {
        throw new BridgeError(ErrorCode.INTERNAL, `标签页 ${tabId} 归组校验失败：期望 ${groupId}，实际 ${grouped.groupId}`)
      }
      await recordGroupTabsLocked(managed, group)
    } catch (err) {
      // 新建的分组没有所有权记录，留着只会变成一个同名但不受管的用户分组。
      await restoreTabGrouping(tabId, priorGroupId).catch(() => {})
      throw err
    }
  })
}

const LOAD_TIMEOUT_MS = 45_000
/**
 * 页面动作的兜底超时。调用方（MCP server）会按动作传更贴切的值下来，
 * 这里只在没传时生效，且必须明显短于上游 —— 否则上游先超时，
 * 用户看到的就是一句无意义的 "Request timed out"，而不是「页面没响应，刷新试试」。
 */
const CONTENT_TIMEOUT_MS = 20_000

export function toTabInfo(tab: chrome.tabs.Tab): TabInfo {
  return {
    tabId: tab.id ?? -1,
    url: tab.url ?? '',
    title: tab.title ?? '',
    active: tab.active ?? false,
  }
}

/**
 * 这是所有权边界的最后一道闸；若返回值携带组外页面的 URL 或标题，就已经造成详情泄露。
 * 校验与构造共用同一份快照，避免校验后又读取另一份未经核验的数据。
 */
export async function managedTabInfo(tabId: number): Promise<TabInfo> {
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab || !isChatUrl(tab.url) || !(await isManagedTab(tab))) {
    throw new BridgeError(
      ErrorCode.NO_TAB,
      `标签页 ${tabId} 已不在 Agent Bridge 受管分组内，不返回其详情`,
    )
  }
  return toTabInfo(tab)
}

export async function queryChatTabs(): Promise<chrome.tabs.Tab[]> {
  return chrome.tabs.query({ url: CHATGPT_PATTERNS })
}

/**
 * 只返回受管分组里的 ChatGPT 标签页。一次查询全部 ChatGPT 页后按
 * windowId/groupId 所有权对过滤，避免按窗口逐组发起 tabs.query。
 */
export async function queryGroupChatTabs(): Promise<chrome.tabs.Tab[]> {
  const groups = await queryManagedGroups()
  if (groups.length === 0) return []
  const owners = new Set(groups.map((group) => `${group.windowId}:${group.id}`))
  const tabs = await queryChatTabs()
  return tabs.filter(
    (tab) => tab.groupId !== undefined && owners.has(`${tab.windowId}:${tab.groupId}`),
  )
}

export function isChatUrl(url: string | undefined): boolean {
  return !!url && (url.startsWith('https://chatgpt.com/') || url.startsWith('https://chat.openai.com/'))
}

/** 轮询等待页面加载完成。ChatGPT 是 SPA，status=complete 只保证文档就绪，不保证会话渲染完。 */
export async function waitForTabComplete(tabId: number, timeoutMs = LOAD_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (!tab) throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${tabId} 已关闭`)
    if (tab.status === 'complete') return
    await sleep(250)
  }
  throw new BridgeError(
    ErrorCode.OUTCOME_UNKNOWN,
    `标签页 ${tabId} 在 ${timeoutMs}ms 内没有加载完成；导航可能仍在进行，先核对页面状态再决定下一步`,
  )
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 从 URL 或裸 id 里提取会话 id。 */
export function conversationIdOf(input: string | undefined): string | null {
  if (!input) return null
  const fromUrl = input.match(/\/c\/([0-9a-zA-Z-]+)/)
  if (fromUrl) return fromUrl[1]
  return /^[0-9a-zA-Z-]{8,}$/.test(input.trim()) ? input.trim() : null
}

/**
 * 定位 ChatGPT 动作要操作的受管标签页。回退顺序：
 * 显式 tabId（必须受管）> conversation（精确指名时允许收养）>
 * 该 agent 上次用过的受管标签页。没有“任意 ChatGPT 页”兜底。
 */
export async function resolveTabId(
  explicit?: number,
  agentId?: string,
  conversation?: string,
  deadline?: number,
  allowPoisonedRecovery = false,
): Promise<number> {
  assertManagedRecoveryIdle()

  let tabId: number
  if (explicit !== undefined) {
    const tab = await chrome.tabs.get(explicit).catch(() => null)
    if (!tab) throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${explicit} 不存在`)
    if (!(await isManagedTab(tab))) {
      throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${explicit} 不在 Agent Bridge 受管分组内`)
    }
    tabId = explicit
  } else if (conversation !== undefined) {
    const convId = conversationIdOf(conversation)
    if (!convId) throw new BridgeError(ErrorCode.BAD_PARAMS, `conversation 格式不合法：${conversation}`)
    tabId = await resolveByConversation(convId, agentId, deadline)
  } else {
    const remembered = await recallTab(agentId)
    const tab = remembered !== undefined ? await chrome.tabs.get(remembered).catch(() => null) : null
    if (!tab || !isChatUrl(tab.url)) {
      throw new BridgeError(
        ErrorCode.NO_TAB,
        '当前任务还没有关联的标签页。先用 chatgpt_new_conversation 开新会话，或用 conversation 参数指定会话',
      )
    }
    if (!(await isManagedTab(tab))) {
      throw new BridgeError(
        ErrorCode.NO_TAB,
        `上次关联的标签页 ${remembered} 已移出 Agent Bridge 受管分组，请重新指定 conversation`,
      )
    }
    tabId = remembered!
  }

  assertManagedTabReady(tabId, allowPoisonedRecovery)
  return tabId
}

export interface ResolvedPageTab {
  tabId: number
  /** true 时通用 page.* 也要服从受管恢复门闩。 */
  managed: boolean
}

/**
 * 通用 page.* 的显式 tabId 可以指向任意已授权站点；只有 conversation 或
 * 缺省 remembered 路由才沿用 ChatGPT 受管解析，避免破坏通用页面能力。
 */
export async function resolvePageTab(
  explicit?: number,
  agentId?: string,
  conversation?: string,
  deadline?: number,
): Promise<ResolvedPageTab> {
  if (conversation !== undefined || explicit === undefined) {
    return { tabId: await resolveTabId(explicit, agentId, conversation, deadline), managed: true }
  }

  const tab = await chrome.tabs.get(explicit).catch(() => null)
  if (!tab) throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${explicit} 不存在`)
  if (isChatUrl(tab.url)) {
    if (!(await isManagedTab(tab))) {
      throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${explicit} 是组外私人 ChatGPT 页面，拒绝通过 page.* 绕过所有权边界`)
    }
    assertPageTabReady(explicit, true)
    return { tabId: explicit, managed: true }
  }
  assertPageTabReady(explicit, false)
  return { tabId: explicit, managed: false }
}

/** 会话的「查找或新建」必须 single-flight，否则并发调用会各开一个相同会话的标签页（B-04.3）。 */
interface ConversationFlight {
  promise: Promise<number>
  waiters: Map<symbol, number>
  phase: 'searching' | 'effect-issued'
}

const conversationInflight = new Map<string, ConversationFlight>()

/** single-flight 登记的最长存活时间，防止一次卡死让某个会话永久不可用。 */
const MAX_CONVERSATION_FLIGHT_MS = 90_000

function activeConversationDeadline(flight: ConversationFlight): number {
  const now = Date.now()
  for (const [token, cap] of flight.waiters) {
    if (cap <= now) flight.waiters.delete(token)
  }
  if (flight.waiters.size === 0) {
    throw new BridgeError(ErrorCode.TIMEOUT, '所有会话定位调用均已超过 deadline，未继续执行副作用')
  }
  return Math.max(...flight.waiters.values())
}

async function awaitConversationFlight(
  flight: ConversationFlight,
  deadline: number,
): Promise<number> {
  const deadlineError = (): BridgeError => flight.phase === 'effect-issued'
    ? new BridgeError(
      ErrorCode.OUTCOME_UNKNOWN,
      '会话定位超过 deadline，标签页可能已经创建或已被收养；请先核对分组状态再决定下一步',
    )
    : new BridgeError(ErrorCode.TIMEOUT, '会话定位超过 deadline，未返回标签页')
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw deadlineError()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(deadlineError()),
      remaining,
    )
  })
  try {
    return await Promise.race([flight.promise, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function resolveByConversation(convId: string, agentId?: string, deadline?: number): Promise<number> {
  const ownDeadline = deadline ?? Date.now() + 45_000
  if (ownDeadline <= Date.now()) throw new BridgeError(ErrorCode.TIMEOUT, '会话定位到达时已超过 deadline')

  const token = Symbol(convId)
  let flight = conversationInflight.get(convId)
  if (!flight) {
    const record: ConversationFlight = {
      waiters: new Map([[token, ownDeadline]]),
      promise: Promise.resolve(-1),
      phase: 'searching',
    }
    // 看门狗：single-flight 的价值是「并发调用不各建一个标签页」，代价不能是
    // 一次卡死就让这个会话永久不可用。到时无论 promise 有没有 settle 都撤销登记，
    // 后续调用可以重新尝试（最坏是多开一个页面，cleanup 能收拾）。
    const watchdog = setTimeout(() => {
      if (conversationInflight.get(convId) === record) conversationInflight.delete(convId)
    }, MAX_CONVERSATION_FLIGHT_MS)
    record.promise = Promise.resolve()
      .then(() => doResolveByConversation(
        convId,
        () => activeConversationDeadline(record),
        () => { record.phase = 'effect-issued' },
      ))
      .finally(() => {
        clearTimeout(watchdog)
        if (conversationInflight.get(convId) === record) conversationInflight.delete(convId)
      })
    conversationInflight.set(convId, record)
    flight = record
  } else {
    flight.waiters.set(token, ownDeadline)
  }

  try {
    const tabId = await awaitConversationFlight(flight, ownDeadline)
    if (Date.now() >= ownDeadline) {
      throw flight.phase === 'effect-issued'
        ? new BridgeError(
          ErrorCode.OUTCOME_UNKNOWN,
          '会话定位在本调用 deadline 后完成，标签页可能已经创建或已被收养；请先核对分组状态再决定下一步',
        )
        : new BridgeError(ErrorCode.TIMEOUT, '会话定位在本调用 deadline 后完成，未关联标签页')
    }
    // single-flight 只共享定位/创建；每个调用方独立服从自己的 deadline 并记录路由。
    await rememberTab(tabId, agentId)
    return tabId
  } finally {
    flight.waiters.delete(token)
  }
}

/** 把标签页放回归组前的位置：原来有分组就回去，原来没有就退出分组。 */
async function restoreTabGrouping(tabId: number, priorGroupId: number | undefined): Promise<void> {
  if (priorGroupId !== undefined && priorGroupId >= 0) {
    await chrome.tabs.group({ tabIds: tabId, groupId: priorGroupId })
  } else {
    await chrome.tabs.ungroup(tabId)
  }
}

async function adoptConversationTab(
  tab: chrome.tabs.Tab,
  convId: string,
  deadline: number,
  markEffectIssued: () => void,
): Promise<number> {
  if (tab.id === undefined) throw new BridgeError(ErrorCode.INTERNAL, '待收养标签页没有 id')
  if (Date.now() >= deadline) throw new BridgeError(ErrorCode.TIMEOUT, '会话收养超过 deadline，未修改分组')
  assertManagedRecoveryIdle()

  const current = await chrome.tabs.get(tab.id).catch(() => null)
  if (!current || conversationIdOf(current.url) !== convId) {
    throw new BridgeError(ErrorCode.NO_TAB, '候选标签页已导航到其他会话，未执行收养')
  }
  const alreadyManaged = await isManagedTab(current)
  if (alreadyManaged) return tab.id
  if (Date.now() >= deadline) throw new BridgeError(ErrorCode.TIMEOUT, '会话收养超过 deadline，未修改分组')

  const priorGroupId = current.groupId
  assertManagedRecoveryIdle()
  markEffectIssued()
  await assignToGroup(tab.id)
  const adopted = await chrome.tabs.get(tab.id).catch(() => null)
  if (!adopted || conversationIdOf(adopted.url) !== convId) {
    await restoreTabGrouping(tab.id, priorGroupId).catch(() => {})
    throw new BridgeError(ErrorCode.NO_TAB, '标签页在收养期间导航到其他会话，已撤销收养')
  }
  await log('info', '显式会话已收养 1 个组外 ChatGPT 标签页').catch(() => {})
  return tab.id
}

async function doResolveByConversation(
  convId: string,
  currentDeadline: () => number,
  markEffectIssued: () => void,
): Promise<number> {
  const tabs = await queryChatTabs()
  // 必须完整解析后等值比较；includes 会让短 id 前缀命中另一条会话。
  const matches = tabs.filter((tab) => conversationIdOf(tab.url) === convId)
  let fallback: chrome.tabs.Tab | undefined

  // 单副本也要实时复核 URL；多副本则优先选 content 真正响应且自报 URL 一致的页面。
  for (const tab of matches) {
    if (tab.id === undefined) continue
    const cap = currentDeadline()
    const current = await chrome.tabs.get(tab.id).catch(() => null)
    if (!current || conversationIdOf(current.url) !== convId) continue
    fallback ??= current
    const remaining = cap - Date.now()
    if (remaining <= 250) continue
    const status = await sendToContent(
      tab.id,
      ActionName.CHAT_STATUS,
      { probeOnly: true },
      Math.min(10_000, remaining),
      undefined,
      cap,
      false,
    ).catch(() => null)
    if (status && conversationIdOf(status.url) === convId) {
      return adoptConversationTab(current, convId, currentDeadline(), markEffectIssued)
    }
  }

  if (fallback?.id !== undefined) {
    return adoptConversationTab(fallback, convId, currentDeadline(), markEffectIssued)
  }

  const cap = currentDeadline()
  if (cap - Date.now() <= 3_000) throw new BridgeError(ErrorCode.TIMEOUT, '预算不足，未创建标签页')
  markEffectIssued()
  return createManagedChatTab(`https://chatgpt.com/c/${convId}`, false, cap)
}

/**
 * 新建一个受管 ChatGPT 标签页：create → 导航 fence → tracker → 归组 → 等导航。
 *
 * fence 或归组失败时必须关掉刚创建的页面。扩展创建的页面绝不能以「组外孤儿」形式留下：
 * 那种页面既不受 cleanup 管理，也无法被后续调用路由到，只会一直堆在用户浏览器里。
 * 导航超时不回滚——那时页面已经归组，属于正常的 OUTCOME_UNKNOWN。
 */
export async function createManagedChatTab(url: string, active: boolean, deadline: number): Promise<number> {
  assertManagedRecoveryIdle()
  const created = await chrome.tabs.create({ url, active })
  if (created.id === undefined) throw new BridgeError(ErrorCode.INTERNAL, '新建标签页没有返回 id')
  const tabId = created.id

  let fenceGen: number
  try {
    // create 之前拿不到 tabId，fence 只能紧随其后——这是已知的最小窗口。
    fenceGen = await persistFence(tabId, 'navigation')
  } catch (err) {
    await chrome.tabs.remove(tabId).catch(() => {})
    throw new BridgeError(
      ErrorCode.INTERNAL,
      '新标签页的导航屏障未能持久化，已按安全策略关闭该标签页',
      err instanceof Error ? err.message : String(err),
    )
  }

  const nav = trackNavigation(tabId, { onSettled: () => clearFence(tabId, fenceGen) })
  try {
    // 先建立所有权边界；导航超时也不能把扩展创建的会话页留在组外。
    await assignToGroup(tabId)
  } catch (err) {
    // 关闭会触发 onRemoved，tracker 随即收尾并退休本代 fence。
    await chrome.tabs.remove(tabId).catch(() => {})
    await nav.catch(() => {})
    throw err
  }
  await awaitNavigation(nav, deadline)
  return tabId
}

/**
 * 页面在扩展安装/更新之前就打开的话，里面没有 content script。
 * 这里按 manifest 里登记的产物路径补注入一次。
 */
/** 补注入的时间上限。注入本身应当很快；拖久了说明页面根本没法承接脚本。 */
const INJECT_TIMEOUT_MS = 5_000

/**
 * 读动作第一次尝试的时间上限。
 * 健康页面远快于此；留出余量是为了在页面「收得到消息却不应答」时还有预算补注入重试。
 */
const FIRST_READ_ATTEMPT_MS = 4_000

/**
 * 浏览器冻结后台标签页时的指引。
 * 注意不要只说「刷新页面」——实测刷新后它在后台会被立刻冻回去，真正有效的是把页面切到
 * 前台，或者从源头关掉该站点的休眠。
 */
const FROZEN_TAB_HINT =
  '页面联系不上，且补注入没能成功——这个标签页多半被浏览器冻结了'
  + '（Edge 的「睡眠标签页」、Chrome 的「内存节省程序」都会这样处理长时间没看的后台页面）。'
  + '立刻恢复：把该 ChatGPT 标签页切到前台。避免复发：在浏览器设置里搜「睡眠标签页」或「内存节省」，'
  + '把休眠等待时间调长（例如 12 小时），或者把 chatgpt.com 加进永不休眠的站点例外（部分版本没有这个选项）。'

/**
 * 最近补注入失败过的标签页（tabId -> 失败时刻）。
 *
 * 记住它是为了不必每次调用都重付一次注入超时：同一会话开了两个副本、其中一个被
 * 浏览器冻结时，每次定位都会先在死副本上白等 5 秒，把调用方的预算吃光。
 * 页面一旦重新加载完成就立刻遗忘——刷新正是它的恢复手段，不能被这份记忆挡住。
 */
export const injectionFailures = new Map<number, number>()
const INJECTION_FAILURE_TTL_MS = 60_000

export function hasRecentInjectionFailure(tabId: number): boolean {
  const failedAt = injectionFailures.get(tabId)
  if (failedAt === undefined) return false
  if (Date.now() - failedAt > INJECTION_FAILURE_TTL_MS) {
    injectionFailures.delete(tabId)
    return false
  }
  return true
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // 重新加载完成 = 页面换了新文档，旧的注入失败结论作废。
  if (changeInfo.status === 'complete') injectionFailures.delete(tabId)
})
chrome.tabs.onRemoved.addListener((tabId) => {
  injectionFailures.delete(tabId)
  // 标签页关闭后旧文档不可能继续执行，这是退休全部屏障的充分证据；若残留到 tabId 数字复用，
  // 会把一个全新的页面误判为旧写入仍未结束并 poison。
  void (async () => {
    try {
      await clearFenceKeys(await snapshotFenceKeys(tabId))
    } catch (err) {
      await log('error', `标签页关闭后清理 fence 失败：${err instanceof Error ? err.message : String(err)}`).catch(() => {})
    }
    try {
      await clearPoison(tabId)
    } catch (err) {
      await log('error', `标签页关闭后清理 poison 失败：${err instanceof Error ? err.message : String(err)}`).catch(() => {})
    }
    poisonedTabs.delete(tabId)
  })()
})

async function injectContentScript(tabId: number, budgetMs: number): Promise<void> {
  const files = chrome.runtime.getManifest().content_scripts?.[0]?.js
  if (!files || files.length === 0) {
    throw new BridgeError(ErrorCode.INTERNAL, 'manifest 里没有登记 content script')
  }
  // executeScript 对休眠/丢弃的标签页可能永不 settle（Edge 的睡眠标签页就会这样）。
  // 不加上限的话，这个 await 会把整条会话定位 single-flight 永久钉死，
  // 之后同一会话的每次调用都挂在那个死 flight 上——实测复现过。
  await withTimeout(
    chrome.scripting.executeScript({ target: { tabId }, files }),
    Math.max(1_000, Math.min(INJECT_TIMEOUT_MS, budgetMs)),
    'content script 补注入',
  )
}

function isDisconnectedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return message.includes('Receiving end does not exist') || message.includes('Could not establish connection')
}

/**
 * 把动作转发给页面里的 content script。
 * 第一次连不上就补注入后重试，仍失败说明页面状态不对，让 agent 去刷新。
 */
/** 写动作超时后，底层页面调用仍在跑；把它的收尾登记下来，供 tab 锁等待（B-04.2）。 */
export const writeDrains = new Map<number, Promise<unknown>>()

/** 该标签页是否有进行中的写/导航屏障，或正因恢复失败被隔离。 */
export function hasInflightBarrier(tabId: number): boolean {
  return recoveringTabs.has(tabId) || poisonedTabs.has(tabId) || writeDrains.has(tabId) || navDrains.has(tabId)
}

/** 登记 drain 并按实例自动清理——过期 drain 留在 Map 里会遮蔽新导航（第六轮复验 1.1）。 */
function registerDrain(map: Map<number, Promise<unknown>>, tabId: number, p: Promise<unknown>): void {
  map.set(tabId, p)
  void p.then(
    () => { if (map.get(tabId) === p) map.delete(tabId) },
    () => { if (map.get(tabId) === p) map.delete(tabId) },
  )
}

/** 导航超过兜底时长仍未收尾的标签页：禁止再写，必须 reload 恢复。 */
export const poisonedTabs = new Set<number>()

/** 安装/更新恢复的同步入口门闩；由 single-flight 恢复任务持有。 */
const MANAGED_RECOVERY_FAILED_KEY = 'managedRecoveryFailed'
let managedRecoveryActive = false
let managedRecoveryFailed = false

export const recoveringTabs = new Set<number>()

export function beginManagedRecovery(): void {
  // 只同步置 active；上一 worker 的 failed 位必须一直保留到本轮恢复完整成功。
  managedRecoveryActive = true
}

export async function failManagedRecovery(): Promise<void> {
  managedRecoveryFailed = true
  await chrome.storage.session.set({ [MANAGED_RECOVERY_FAILED_KEY]: Date.now() })
}

export async function clearManagedRecoveryFailure(): Promise<void> {
  await chrome.storage.session.remove(MANAGED_RECOVERY_FAILED_KEY)
  managedRecoveryFailed = false
}

export function endManagedRecovery(): void {
  managedRecoveryActive = false
}

export function isManagedRecoveryActive(): boolean {
  return managedRecoveryActive || managedRecoveryFailed
}

export function assertManagedRecoveryIdle(): void {
  if (managedRecoveryFailed) {
    throw new BridgeError(
      ErrorCode.TAB_NOT_READY,
      '扩展更新恢复屏障未能持久化，已按安全策略暂停受管标签页操作；请在 chrome://extensions 重载 Agent Bridge',
    )
  }
  if (managedRecoveryActive) {
    throw new BridgeError(ErrorCode.TAB_NOT_READY, '受管标签页正在执行扩展更新恢复，请稍后重试')
  }
}

/**
 * 纯内存同步复核，必须紧贴副作用调用且中间不能 await；这样恢复事件不能在
 * “检查通过”和 sendMessage/reload/update 之间插队。
 */
export function assertManagedTabReady(tabId: number, allowPoisonedRecovery = false): void {
  assertManagedRecoveryIdle()
  if (recoveringTabs.has(tabId)) {
    throw new BridgeError(ErrorCode.TAB_NOT_READY, `标签页 ${tabId} 正在执行扩展更新恢复，请稍后重试`)
  }
  if (!allowPoisonedRecovery && poisonedTabs.has(tabId)) {
    throw new BridgeError(
      ErrorCode.TAB_NOT_READY,
      `标签页 ${tabId} 的导航长时间未收尾，已禁止写入；用 chatgpt_reload 恢复`,
    )
  }
}

export function assertPageTabReady(tabId: number, managed: boolean): void {
  if (managed) assertManagedRecoveryIdle()
  if (recoveringTabs.has(tabId) || poisonedTabs.has(tabId)) {
    throw new BridgeError(ErrorCode.TAB_NOT_READY, `标签页 ${tabId} 正在导航或恢复，暂不可操作`)
  }
}

/** 恢复开始前一次性持久化全部 poison；落盘失败时内存不产生半套状态。 */
export async function poisonTabs(tabIds: number[]): Promise<void> {
  const unique = [...new Set(tabIds)]
  if (unique.length === 0) return
  const poisonedAt = Date.now()
  const stored: Record<string, number> = {}
  for (const tabId of unique) stored[`poison:${tabId}`] = poisonedAt
  await chrome.storage.session.set(stored)
  for (const tabId of unique) poisonedTabs.add(tabId)
}

/**
 * fence 持久化（第八/九轮复验）：service worker 被回收后内存里的锁和 drain 全没了，
 * 但浏览器侧的导航/页面动作可能还在跑。规则：
 * - fence 必须在副作用发生前 await 落盘；写不进去就不执行动作（fail-closed）
 * - fence 带 generation token，只有持有者能清——旧 drain 不得清掉新 fence
 * - poison 本身也持久化，跨 worker 重启有效
 */
interface Fence {
  kind: 'write' | 'navigation'
  generation: number
  startedAt: number
}

let fenceGeneration = 0

function fenceKey(tabId: number, generation: number): string {
  return `fence:${tabId}:${generation}`
}

export async function persistFence(tabId: number, kind: Fence['kind']): Promise<number> {
  const generation = ++fenceGeneration + Date.now() * 1000
  const fence: Fence = { kind, generation, startedAt: Date.now() }
  // 每一代使用独立 key。旧 drain 只能删除自己的 key，不存在 get/remove 间隙
  // 把后写入的新一代 fence 一并删掉的 CAS 竞态。
  await chrome.storage.session.set({ [fenceKey(tabId, generation)]: fence })
  return generation
}

export async function clearFence(tabId: number, generation: number): Promise<void> {
  await chrome.storage.session.remove(fenceKey(tabId, generation))
}

/** 捕获当前已存在的 fence key；调用方只删除这份快照，不能误删并发新一代。 */
export async function snapshotFenceKeys(
  tabId: number,
  kind?: Fence['kind'],
): Promise<string[]> {
  const prefix = `fence:${tabId}:`
  const all = await chrome.storage.session.get(null)
  return Object.entries(all)
    .filter(([key, value]) => key.startsWith(prefix) && (kind === undefined || (value as Fence).kind === kind))
    .map(([key]) => key)
}

export async function clearFenceKeys(keys: string[]): Promise<void> {
  if (keys.length > 0) await chrome.storage.session.remove(keys)
}

async function persistPoison(tabId: number): Promise<void> {
  await chrome.storage.session.set({ [`poison:${tabId}`]: Date.now() })
}

export async function clearPoison(tabId: number): Promise<void> {
  await chrome.storage.session.remove(`poison:${tabId}`)
}

/** 新 worker 启动时调用：把所有遗留 fence/poison 的标签页标记为 poison。 */
export async function restoreFences(): Promise<void> {
  // 读取失败不能解释成“没有 fence”；否则桥会在未知旧副作用仍运行时重新接单。
  const all = await chrome.storage.session.get(null)
  const navigationKeys = new Map<number, string[]>()

  for (const [key, value] of Object.entries(all)) {
    if (key === MANAGED_RECOVERY_FAILED_KEY) {
      managedRecoveryFailed = true
      continue
    }
    const isFence = key.startsWith('fence:')
    const isPoison = key.startsWith('poison:')
    if (!isFence && !isPoison) continue
    const tabId = Number(key.split(':')[1])
    if (!Number.isFinite(tabId)) continue
    poisonedTabs.add(tabId)
    // 只有导航 fence 可以用「页面 complete/关闭」来自愈；写 fence 无法证明
    // content 侧副作用已结束，只能等显式 reload 解除。
    if (isFence && (value as Fence).kind === 'navigation') {
      const keys = navigationKeys.get(tabId) ?? []
      keys.push(key)
      navigationKeys.set(tabId, keys)
    }
  }

  // 同时有 write fence 的标签页也要注册 tracker：否则那份导航 fence 没有任何所有者负责
  // 退休，会在每次 worker 重启时把已经恢复好的页面重新 poison。解除隔离由 trackNavigation
  // 自己判断——只要还有残留 write fence，它就不会清 poison。
  for (const [tabId, keys] of navigationKeys) {
    trackNavigation(tabId, {
      onSettled: () => chrome.storage.session.remove(keys),
    })
  }
}

/**
 * 导航 drain：chrome.tabs.reload/update 只是「已发起」，页面可能还在加载。
 * drain 必须独立于调用方的 timeout 活到导航真正收尾（complete 或标签页关闭），
 * 否则锁释放时导航还在跑（第五轮复验）。
 */
export const navDrains = new Map<number, Promise<unknown>>()

/** 导航 drain 的兜底上限：防泄漏用，正常导航远早于此收尾。 */
const NAV_DRAIN_CAP_MS = 5 * 60_000

/**
 * 登记一次导航。事件驱动：先观察到 loading 再观察到 complete（或标签页关闭）
 * 才算这次导航真的收尾——轮询只看 status 会把「旧页面的 complete」误认为
 * 新导航已结束（第七轮复验 1.2）。调用方必须在发起 reload/update 之前调用。
 * drain 只受导航真实状态驱动，不受请求 deadline 影响。
 */
export type NavigationOutcome = 'complete' | 'poison' | 'aborted'

export interface NavigationTrackerOptions {
  /** 仅在导航 API 尚未受理时撤销预注册 tracker；不会清除既有 poison。 */
  abortSignal?: AbortSignal
  /** 导航结果和 poison 存储处理结束后执行，通常用于清理本代 fence。 */
  onSettled?: () => Promise<void>
  /**
   * 本次导航的真实结局。调用方要判断「这次导航是否正常收尾」就看它，
   * 不要去猜 poisonedTabs 的来源——那是标签页级共享状态，可能由别的动作写入。
   */
  onOutcome?: (outcome: NavigationOutcome) => void
}

export function trackNavigation(tabId: number, options: NavigationTrackerOptions = {}): Promise<void> {
  type Outcome = NavigationOutcome
  let resolveOutcome!: (outcome: Outcome) => void
  const outcome = new Promise<Outcome>((resolve) => {
    resolveOutcome = resolve
  })

  const drain = outcome.then(async (result) => {
    options.onOutcome?.(result)
    if (result === 'complete') {
      // 导航完成只能证明「这次导航结束了」。标签页上若还有未退休的 write fence，
      // 说明仍有结果未知的页面写入，那份 poison 不归导航层管，不能替它解除。
      const residualWrites = await snapshotFenceKeys(tabId, 'write').catch(() => ['unknown'])
      if (residualWrites.length === 0) {
        // 先确保持久 poison 已删除，再释放内存屏障和 drain。
        await clearPoison(tabId)
        poisonedTabs.delete(tabId)
      }
    } else if (result === 'poison') {
      // 内存先 fail-closed；持久化失败时必须保留原 fence，供下个 worker 恢复。
      poisonedTabs.add(tabId)
      await persistPoison(tabId)
    }
    // 只有状态持久化成功后才能退休本代 fence。persistPoison/clearPoison 失败时
    // 不执行回调，避免跨 worker 的最后一道 durable 证据被 finally 清掉。
    await options.onSettled?.()
  }).catch((err: unknown) => {
    poisonedTabs.add(tabId)
    throw err
  })
  registerDrain(navDrains, tabId, drain)

  let sawLoading = false
  let finished = false
  let capTimer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined

  const finish = (result: Outcome) => {
    if (finished) return
    finished = true
    chrome.tabs.onUpdated.removeListener(onUpdated)
    chrome.tabs.onRemoved.removeListener(onRemoved)
    if (capTimer !== undefined) clearTimeout(capTimer)
    if (options.abortSignal && onAbort) options.abortSignal.removeEventListener('abort', onAbort)
    resolveOutcome(result)
  }
  const onUpdated = (id: number, changeInfo: { status?: string }) => {
    if (id !== tabId) return
    if (changeInfo.status === 'loading') sawLoading = true
    if (changeInfo.status === 'complete' && sawLoading) finish('complete')
  }
  const onRemoved = (id: number) => {
    if (id === tabId) finish('complete')
  }

  chrome.tabs.onUpdated.addListener(onUpdated)
  chrome.tabs.onRemoved.addListener(onRemoved)
  capTimer = setTimeout(() => finish('poison'), NAV_DRAIN_CAP_MS)

  if (options.abortSignal) {
    onAbort = () => finish('aborted')
    if (options.abortSignal.aborted) {
      onAbort()
      return drain
    }
    options.abortSignal.addEventListener('abort', onAbort, { once: true })
  }

  // 兜底轮询：事件可能错过（导航在我们监听前已开始，或 complete 事件没送达）。
  // 观察到 loading 后必须继续轮询——只依赖后续 complete 事件的话，事件一丢就会白挂到
  // NAV_DRAIN_CAP_MS 才 poison 一个其实已经加载好的页面。cap 定时器保证循环一定会退出。
  void (async () => {
    await sleep(1_500)
    for (let i = 0; !finished; i += 1) {
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      if (!tab) return finish('complete')
      if (tab.status === 'loading') {
        sawLoading = true
      } else if (sawLoading) {
        // 见过 loading，现在又是 complete：这次导航已经结束，complete 事件多半丢了。
        return finish('complete')
      } else if (i >= 7) {
        // 一直是 complete 且从没 loading：这次导航是同地址 no-op，视为已收尾。
        return finish('complete')
      }
      await sleep(sawLoading ? 1_000 : 500)
    }
  })()

  return drain
}

/** 等待导航收尾，但受调用方 deadline 约束；到期抛 OUTCOME_UNKNOWN，drain 继续存活。 */
export async function awaitNavigation(drain: Promise<void>, deadline: number): Promise<void> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    throw new BridgeError(ErrorCode.OUTCOME_UNKNOWN, '导航已发起但超过 deadline 未完成，结果未知')
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new BridgeError(ErrorCode.OUTCOME_UNKNOWN, '导航已发起但在预算内未完成，结果未知；导航可能仍在进行'))
    }, remaining)
  })
  try {
    await Promise.race([drain, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const WRITE_DRAIN_CAP_MS = 10_000

async function poisonAfterFenceFailure(tabId: number): Promise<void> {
  poisonedTabs.add(tabId)
  try {
    await persistPoison(tabId)
  } catch (err) {
    // 连 poison 都无法持久化时，当前 worker 必须升级为全局恢复失败门闩。
    await failManagedRecovery().catch(() => {})
    throw err
  }
}

/**
 * 写 RPC 超时后底层 Promise 可能永不 settle。最多再等一个短恢复窗口；到期后
 * 保留原 fence、持久 poison 并释放队列，让显式 reload 能接管恢复。
 */
function createWriteDrain(
  tabId: number,
  generation: number,
  raw: Promise<unknown>,
  rejectionProvesUndelivered: boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let finished = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const settle = (fn: () => Promise<void>) => {
      if (finished) return
      finished = true
      if (timer !== undefined) clearTimeout(timer)
      void fn().then(resolve, reject)
    }
    timer = setTimeout(() => {
      settle(async () => {
        // 不清 fence：它是下个 worker 判断未知旧写入的 durable 证据。
        await poisonAfterFenceFailure(tabId)
      })
    }, WRITE_DRAIN_CAP_MS)

    raw.then(
      () => settle(async () => {
        try {
          await clearFence(tabId, generation)
        } catch (err) {
          await poisonAfterFenceFailure(tabId)
          throw err
        }
      }),
      () => settle(async () => {
        if (!rejectionProvesUndelivered) {
          // 投递后的拒绝可能发生在页面已经执行副作用之后；保留 durable fence 才不会把未知结果伪装成未执行。
          await poisonAfterFenceFailure(tabId)
          return
        }
        try {
          await clearFence(tabId, generation)
        } catch (err) {
          await poisonAfterFenceFailure(tabId)
          throw err
        }
      }),
    )
  })
}

/**
 * 写动作已发出但调用方先超时时，把底层 Promise 的收尾交给有限 drain。
 * raw 若在恢复窗口内 settle 会退休本代 fence；否则保留 fence 并持久 poison。
 */
export function registerWriteDrain(
  tabId: number,
  generation: number,
  raw: Promise<unknown>,
  rejectionProvesUndelivered = false,
): void {
  registerDrain(writeDrains, tabId, createWriteDrain(tabId, generation, raw, rejectionProvesUndelivered))
}

export async function clearSettledWriteFence(
  tabId: number,
  generation: number,
  action: ActionName,
): Promise<void> {
  try {
    await clearFence(tabId, generation)
  } catch (err) {
    await poisonAfterFenceFailure(tabId).catch(() => {})
    throw new BridgeError(
      ErrorCode.OUTCOME_UNKNOWN,
      `动作 ${action} 已得到页面响应，但写屏障清理失败；请先 reload 恢复，不要直接重试`,
      err instanceof Error ? err.message : String(err),
    )
  }
}

export async function sendToContent<A extends ActionName>(
  tabId: number,
  action: A,
  params: ActionParams[A],
  timeoutMs = CONTENT_TIMEOUT_MS,
  agentId?: string,
  deadlineAt?: number,
  rememberResult = true,
): Promise<ActionResult[A]> {
  const message: ContentRequest = { __agentBridge: true, action, params, deadlineAt }
  const isWrite = WRITE_ACTION_NAMES.has(action)

  // 写 fence 必须先落盘再发消息；落盘失败就不执行——
  // 宁可动作不做，也不能让 worker 重启后丢失屏障（第九轮复验 1.1）。
  let fenceGen: number | null = null
  if (isWrite) {
    try {
      fenceGen = await persistFence(tabId, 'write')
    } catch (err) {
      throw new BridgeError(
        ErrorCode.INTERNAL,
        '写屏障未能持久化，按安全策略不执行该写动作',
        err instanceof Error ? err.message : String(err),
      )
    }
  }

  if (fenceGen !== null) {
    // storage.session.set 期间用户可能移组，或 install/update 恢复可能同步置门闩。
    // 完整异步复核后，最后一个同步 assert 必须紧贴 sendMessage，中间不得再 await。
    try {
      const current = await chrome.tabs.get(tabId).catch(() => null)
      if (!current || !(await isManagedTab(current))) {
        throw new BridgeError(ErrorCode.NO_TAB, `标签页 ${tabId} 已离开 Agent Bridge 受管分组，写动作未执行`)
      }
      assertManagedTabReady(tabId)
    } catch (err) {
      try {
        await clearFence(tabId, fenceGen)
      } catch {
        await poisonAfterFenceFailure(tabId).catch(() => {})
      }
      throw err
    }
  }

  let response: ContentResponse | undefined
  // 读动作的第一次尝试只给一小段预算：扩展重载后的僵尸 content script 有两种表现，
  // 一种是明确断连（立即拒绝），另一种是「收得到消息、永远不回复」。后者只能靠超时
  // 察觉；把整份预算压在第一次尝试上，就没有机会补注入自救了（实测踩到）。
  const canRetryRead = !isWrite
  const firstAttemptMs = canRetryRead ? Math.min(timeoutMs, FIRST_READ_ATTEMPT_MS) : timeoutMs
  const raw = chrome.tabs.sendMessage(tabId, message)
  try {
    response = await withTimeout<ContentResponse>(raw, firstAttemptMs, action)
  } catch (err) {
    if (isWrite && fenceGen !== null) {
      if (isDisconnectedError(err)) {
        // 页面里根本没有 listener，消息确定没有投递过——不存在未知副作用，可以安全退休 fence。
        // 不做补注入重试：那等于可能重复执行写副作用。
        registerWriteDrain(tabId, fenceGen, raw, true)
        throw new BridgeError(
          ErrorCode.TAB_NOT_READY,
          `动作 ${action} 未能送达页面：里面没有 content script（扩展更新后的旧页面就是这样），该动作确定没有执行。用 chatgpt_reload 刷新页面后重试`,
          err instanceof Error ? err.message : String(err),
        )
      }
      // 调用方立即收到 OUTCOME_UNKNOWN；queue tail 最多再等一个短恢复窗口。
      // 到期后保留 fence 并 poison，避免 raw 永不 settle 永久堵死 reload。
      registerWriteDrain(tabId, fenceGen, raw)
      throw new BridgeError(
        ErrorCode.OUTCOME_UNKNOWN,
        `动作 ${action} 已送达页面但响应失败，执行结果未知；请先核对页面状态再决定是否重试`,
        err instanceof Error ? err.message : String(err),
      )
    }
    // 读动作幂等，重发安全：无响应也按「可能是僵尸」处理，补注入后再试一次。
    // content 侧有安装哨兵，重复注入不会产生第二个 listener。
    const unresponsive = err instanceof BridgeError && err.code === ErrorCode.TIMEOUT
    if (!isDisconnectedError(err) && !(canRetryRead && unresponsive)) throw err
    if (canRetryRead && unresponsive && deadlineAt !== undefined && deadlineAt - Date.now() <= 1_000) {
      throw err
    }
    if (hasRecentInjectionFailure(tabId)) {
      // 刚刚才在这个标签页上白等过一次注入超时，没有理由再等一次。
      throw new BridgeError(
        ErrorCode.TAB_NOT_READY,
        FROZEN_TAB_HINT,
      )
    }
    const injectBudget = deadlineAt === undefined ? INJECT_TIMEOUT_MS : deadlineAt - Date.now()
    await injectContentScript(tabId, injectBudget).catch((injectErr: unknown) => {
      injectionFailures.set(tabId, Date.now())
      const reason = injectErr instanceof Error ? injectErr.message : String(injectErr)
      // 产物带 hash：重新构建后旧文件就被删了，而 Chrome 仍按加载时的 manifest 去找它。
      // 这时刷新页面没有用，必须重载扩展本身。
      const stale = reason.includes('Could not load file')
      throw new BridgeError(
        ErrorCode.TAB_NOT_READY,
        stale
          ? '扩展产物已重新构建，但 Chrome 里加载的还是旧版本。去 chrome://extensions 重载 Agent Bridge，再刷新 ChatGPT 页面'
          : FROZEN_TAB_HINT,
        reason,
      )
    })
    // 重试只能用剩下的预算：第一次尝试已经花掉一部分，再按原始 timeoutMs 计时会超出 deadline。
    const retryBudget = deadlineAt === undefined
      ? timeoutMs
      : Math.max(1_000, Math.min(timeoutMs, deadlineAt - Date.now() - 500))
    response = await withTimeout<ContentResponse>(chrome.tabs.sendMessage(tabId, message), retryBudget, action).catch(
      (retryErr: unknown) => {
        throw new BridgeError(
          ErrorCode.TAB_NOT_READY,
          '补注入后仍然联系不上页面，请刷新 ChatGPT 页面后重试',
          retryErr instanceof Error ? retryErr.message : String(retryErr),
        )
      },
    )
  }

  if (!response) {
    if (fenceGen !== null) {
      // 消息已送达却没有合法响应，不能据此断言页面没有执行写副作用。
      registerWriteDrain(tabId, fenceGen, Promise.reject(new Error(`动作 ${action} 没有合法响应`)))
      throw new BridgeError(ErrorCode.OUTCOME_UNKNOWN, `动作 ${action} 已送达页面但没有合法响应，执行结果未知`)
    }
    throw new BridgeError(ErrorCode.TAB_NOT_READY, `动作 ${action} 没有得到页面响应`)
  }
  // 页面 Promise 已 settled，无论业务成功还是明确失败，本代 write fence 都应退休。
  // 先抛业务错误会把 BUSY 等确定性失败变成下个 worker 的永久 poison。
  if (fenceGen !== null) await clearSettledWriteFence(tabId, fenceGen, action)
  if (!response.ok) {
    const error = response.error
    throw new BridgeError(
      error?.code ?? ErrorCode.INTERNAL,
      error?.message ?? `动作 ${action} 执行失败`,
      error?.detail,
    )
  }
  // best-effort：路由状态写失败不能把已经成功的页面动作改判为失败（S-01.2）。
  if (rememberResult) void rememberTab(tabId, agentId).catch(() => {})
  return response.result as ActionResult[A]
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      // 写动作已经发给页面，超时只代表没等到响应，不代表没执行（S-01 复验残留）。
      if (WRITE_ACTION_NAMES.has(label)) {
        reject(
          new BridgeError(
            ErrorCode.OUTCOME_UNKNOWN,
            `动作 ${label} 已发给页面但 ${ms}ms 内没有响应，结果未知。先核对页面状态，不要直接重试`,
          ),
        )
      } else {
        reject(new BridgeError(ErrorCode.TIMEOUT, `动作 ${label} 超过 ${ms}ms 没有返回`))
      }
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}
