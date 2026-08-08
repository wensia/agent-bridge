import type { Settings, LogEntry } from '../background/settings'
import type { ConnectionState } from '../background/bridge'
import type { TabInfo } from './protocol'

export type PopupRequest =
  | { kind: 'status' }
  | { kind: 'connect' }
  | { kind: 'disconnect' }
  | { kind: 'setSettings'; patch: Partial<Settings> }
  | { kind: 'clearLog' }
  | { kind: 'cleanup' }

export interface PopupStatus {
  connection: { state: ConnectionState; detail?: string }
  settings: Settings
  log: LogEntry[]
  /** 仅包含 Agent Bridge 受管分组内的 ChatGPT 标签页。 */
  tabs: TabInfo[]
  /** 分组外 ChatGPT 标签页只暴露数量，不返回标题、URL 或 tabId。 */
  unmanagedCount: number
  hasAllUrls: boolean
  cleanupResult?: {
    closedBlank: number
    closedDuplicate: number
    /** 关闭请求已发出但结果未确认的页面数量，不计入已关闭数量。 */
    unknownClosures?: number
    skippedBusy: number
    /** 预算耗尽、还有页面没处理；已关闭的那些是真关了，不能当成整次失败。 */
    timedOut?: boolean
  }
}

export interface PopupError {
  error: string
}

export type PopupResponse = PopupStatus | PopupError

export const POPUP_CHANNEL = '__agentBridgePopup'

export interface PopupEnvelope {
  [POPUP_CHANNEL]: PopupRequest
}

export function isPopupEnvelope(value: unknown): value is PopupEnvelope {
  return typeof value === 'object' && value !== null && POPUP_CHANNEL in value
}
