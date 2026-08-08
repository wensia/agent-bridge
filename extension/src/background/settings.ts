import { DEFAULT_BRIDGE_URL } from '../shared/protocol'

export interface Settings {
  bridgeUrl: string
  /**
   * 用户是否希望保持连接。持久化——手动断开要活得过 service worker 回收和
   * 浏览器重启，否则 alarm 一响又把连接拉起来（S-13）。
   */
  desiredConnected: boolean
  /** 配对码：与 MCP server 侧 ~/.agent-bridge/pairing-secret 相同。 */
  pairingSecret: string
}

const SETTINGS_KEY = 'settings'

const DEFAULTS: Settings = {
  bridgeUrl: DEFAULT_BRIDGE_URL,
  desiredConnected: true,
  pairingSecret: '',
}

export async function getSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY)
  return { ...DEFAULTS, ...(stored[SETTINGS_KEY] as Partial<Settings> | undefined) }
}

export async function setSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await getSettings()), ...patch }
  await chrome.storage.local.set({ [SETTINGS_KEY]: next })
  return next
}

/* -------------------------------------------------------------------------- */
/* 运行日志                                                                    */
/* -------------------------------------------------------------------------- */

export interface LogEntry {
  ts: number
  level: 'info' | 'warn' | 'error'
  message: string
}

const LOG_KEY = 'log'
const LOG_LIMIT = 80

/**
 * 日志写在 storage.session 而不是内存里 —— service worker 被回收后内存就没了，
 * 而排查问题恰恰需要看被回收之前发生了什么。
 */
export async function log(level: LogEntry['level'], message: string): Promise<void> {
  const stored = await chrome.storage.session.get(LOG_KEY)
  const entries = (stored[LOG_KEY] as LogEntry[] | undefined) ?? []
  entries.push({ ts: Date.now(), level, message })
  await chrome.storage.session.set({ [LOG_KEY]: entries.slice(-LOG_LIMIT) })
}

export async function getLog(): Promise<LogEntry[]> {
  const stored = await chrome.storage.session.get(LOG_KEY)
  return (stored[LOG_KEY] as LogEntry[] | undefined) ?? []
}

export async function clearLog(): Promise<void> {
  await chrome.storage.session.remove(LOG_KEY)
}

/* -------------------------------------------------------------------------- */
/* 每个 agent 各自记住的会话标签页                                             */
/* -------------------------------------------------------------------------- */

const DEFAULT_AGENT = 'direct'
let tabMemoryQueue: Promise<unknown> = Promise.resolve()

function withTabMemoryLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = tabMemoryQueue.then(fn, fn)
  tabMemoryQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

/**
 * 按 agent 分别记录上次操作的标签页。
 * 每个 agent 一个独立的 storage key——共用一个对象时的读-改-写会在并发下
 * 丢更新（B-01.2 的教训），独立 key 从根上消除共享。
 */
function tabKey(agentId: string): string {
  return `lastTab:${agentId}`
}

export function rememberTab(tabId: number, agentId = DEFAULT_AGENT): Promise<void> {
  return withTabMemoryLock(() => chrome.storage.session.set({ [tabKey(agentId)]: tabId }))
}

export function recallTab(agentId = DEFAULT_AGENT): Promise<number | undefined> {
  return withTabMemoryLock(async () => {
    const stored = await chrome.storage.session.get(tabKey(agentId))
    return stored[tabKey(agentId)] as number | undefined
  })
}

export function forgetTabIf(tabId: number, agentId = DEFAULT_AGENT): Promise<void> {
  return withTabMemoryLock(async () => {
    const key = tabKey(agentId)
    const stored = await chrome.storage.session.get(key)
    if (stored[key] === tabId) await chrome.storage.session.remove(key)
  })
}

/**
 * 按候选顺序原子认领尚未被任何 agent 记住的标签页。
 * 读取占用集和写入本 agent 记录必须处于同一锁内，否则两个新 agent 会同时选中同一页。
 */
export function claimUnrememberedTab(
  candidates: number[],
  agentId = DEFAULT_AGENT,
): Promise<number | undefined> {
  return withTabMemoryLock(async () => {
    const all = await chrome.storage.session.get(null)
    const claimed = new Set<number>()
    for (const [key, value] of Object.entries(all)) {
      if (key.startsWith('lastTab:') && typeof value === 'number') claimed.add(value)
    }
    const selected = candidates.find((tabId) => !claimed.has(tabId))
    if (selected === undefined) return undefined
    await chrome.storage.session.set({ [tabKey(agentId)]: selected })
    return selected
  })
}

/** 所有 agent 当前记住的标签页集合——整理分组时这些不能动。 */
export function allRememberedTabs(): Promise<Set<number>> {
  return withTabMemoryLock(async () => {
    const all = await chrome.storage.session.get(null)
    const ids = new Set<number>()
    for (const [key, value] of Object.entries(all)) {
      if (key.startsWith('lastTab:') && typeof value === 'number') ids.add(value)
    }
    return ids
  })
}
