import { connect, connectByUser, disconnect, getState } from './bridge'
import { clearLog, getLog, getSettings, log, setSettings } from './settings'
import { isManagedRecoveryActive, queryChatTabs, queryManagedGroups, restoreFences, toTabInfo } from './tabs'
import { dispatch, recoverManagedTabs } from './actions'
import { ActionName, ErrorCode } from '../shared/protocol'
import { BridgeError } from '../shared/errors'
import { isPopupEnvelope, POPUP_CHANNEL } from '../shared/popup-messages'

type ActionResultCleanup = {
  closedBlank: number
  closedDuplicate: number
  unknownClosures?: number
  skippedBusy: number
  timedOut?: boolean
}
import type { PopupRequest, PopupResponse, PopupStatus } from '../shared/popup-messages'

const KEEPALIVE_ALARM = 'agent-bridge-keepalive'
let bootstrapPromise: Promise<void> | undefined

/**
 * service worker 每次被唤醒都会重跑模块顶层代码。普通冷启动只恢复持久屏障和桥连接，
 * 不能刷新页面；扩展 install/update 的僵尸 content script 恢复由 onInstalled 单独触发。
 */
void ensureBootstrap().catch((err: unknown) => reportLifecycleFailure('bootstrap', err))

function ensureBootstrap(): Promise<void> {
  if (bootstrapPromise) return bootstrapPromise
  bootstrapPromise = bootstrap().catch((err: unknown) => {
    bootstrapPromise = undefined
    throw err
  })
  return bootstrapPromise
}

async function bootstrap(): Promise<void> {
  // bootstrap 只负责恢复安全状态，不能自行连接。真正 ingress 在 await 它之后
  // 再按用户意愿连接，确保 onInstalled 恢复也能排在 bridge 接单之前。
  await restoreFences()
}

async function connectIfDesired(): Promise<void> {
  if (isManagedRecoveryActive()) return
  const settings = await getSettings()
  if (settings.desiredConnected) await connect()
}

function reportLifecycleFailure(scope: string, err: unknown): void {
  const reason = err instanceof Error ? err.message : String(err)
  void log('error', `${scope} 失败：${reason}`).catch(() => {})
}

// 被回收后需要有人来唤醒。alarm 是 MV3 里唯一可靠的定时复活手段。
chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 })

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return
  void (async () => {
    await ensureBootstrap()
    if (isManagedRecoveryActive()) return
    const settings = await getSettings()
    // 是否重连只看持久化的用户意愿——手动断开必须活得过 alarm。
    if (!settings.desiredConnected) return
    const { state } = await getState()
    if (state !== 'connected') await connect()
  })().catch((err: unknown) => reportLifecycleFailure('keepalive', err))
})

chrome.runtime.onInstalled.addListener((details) => {
  // 先记事件本身：只有这样才能区分「恢复跑了但没效果」和「事件压根没触发」。
  // 不同浏览器对「手动重载未打包扩展」是否派发 onInstalled 的行为并不一致。
  void log('info', `扩展生命周期事件：onInstalled(${details.reason})`).catch(() => {})
  const ready = ensureBootstrap()
  // 先同步调用 recoverManagedTabs 置恢复门闩；真正查询/刷新在 fence 恢复完成后开始。
  const lifecycle = details.reason === 'install' || details.reason === 'update'
    ? recoverManagedTabs(ready)
    : ready
  void lifecycle
    .then(() => connectIfDesired())
    .catch((err: unknown) => reportLifecycleFailure(`onInstalled(${details.reason})`, err))
})

chrome.runtime.onStartup.addListener(() => {
  void log('info', '扩展生命周期事件：onStartup').catch(() => {})
  // 浏览器启动不是扩展更新：只恢复桥和 fence，不刷新受管标签页。
  void ensureBootstrap()
    .then(() => connectIfDesired())
    .catch((err: unknown) => reportLifecycleFailure('onStartup', err))
})

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (!isPopupEnvelope(message)) return false
  void (async (): Promise<PopupResponse> => {
    await ensureBootstrap()
    return handlePopup(message[POPUP_CHANNEL])
  })().then(
    sendResponse,
    (err: unknown) => sendResponse({ error: err instanceof Error ? err.message : String(err) }),
  )
  // 返回 true 保持消息通道打开，成功或失败都必须给 popup 一个响应。
  return true
})

function assertConnectionSafe(): void {
  if (isManagedRecoveryActive()) {
    throw new BridgeError(
      ErrorCode.TAB_NOT_READY,
      '持久屏障尚未恢复完成或上次恢复失败，暂不连接 MCP server',
    )
  }
}

async function handlePopup(request: PopupRequest): Promise<PopupStatus> {
  switch (request.kind) {
    case 'connect':
      assertConnectionSafe()
      await connectByUser()
      return status()
    case 'disconnect':
      await disconnect()
      return status()
    case 'setSettings': {
      const needsReconnect =
        request.patch.bridgeUrl !== undefined || request.patch.pairingSecret !== undefined
      const wantsConnection = request.patch.desiredConnected ?? (await getSettings()).desiredConnected
      await setSettings(request.patch)
      // 换地址/配对码要重连才生效；disconnect 会把意愿置否，这里按原意愿恢复。
      if (needsReconnect) {
        await disconnect()
        if (wantsConnection) {
          assertConnectionSafe()
          await connectByUser()
        }
      }
      return status()
    }
    case 'clearLog':
      await clearLog()
      return status()
    case 'cleanup': {
      const result = (await dispatch(ActionName.TABS_CLEANUP, {})) as ActionResultCleanup
      const status0 = await status()
      return { ...status0, cleanupResult: result }
    }
    case 'status':
    default:
      return status()
  }
}

async function status(): Promise<PopupStatus> {
  const [connection, settings, logEntries, groups, allChatTabs, hasAllUrls] = await Promise.all([
    getState(),
    getSettings(),
    getLog(),
    queryManagedGroups(),
    queryChatTabs(),
    chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false),
  ])
  const owners = new Set(groups.map((group) => `${group.windowId}:${group.id}`))
  const managedTabs = allChatTabs.filter(
    (tab) => tab.groupId !== undefined && owners.has(`${tab.windowId}:${tab.groupId}`),
  )
  const managedIds = new Set(managedTabs.flatMap((tab) => tab.id === undefined ? [] : [tab.id]))
  const unmanagedCount = allChatTabs.filter(
    (tab) => tab.id === undefined || !managedIds.has(tab.id),
  ).length

  return {
    connection,
    settings,
    log: logEntries,
    tabs: managedTabs.map(toTabInfo),
    unmanagedCount,
    hasAllUrls,
  }
}
