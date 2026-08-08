import { useCallback, useEffect, useRef, useState } from 'react'
import { POPUP_CHANNEL } from '../shared/popup-messages'
import type { PopupRequest, PopupResponse, PopupStatus } from '../shared/popup-messages'

type Tone = 'success' | 'warning' | 'danger' | 'neutral'

const STATE_META: Record<string, { label: string; tone: Tone }> = {
  connected: { label: '已连接', tone: 'success' },
  connecting: { label: '连接中', tone: 'warning' },
  pairing_required: { label: '待配对', tone: 'warning' },
  disconnected: { label: '未连接', tone: 'danger' },
}

/**
 * 连接状态的一句话说明。
 * 不把 `code=1006` 这类底层细节直接抛给用户 —— 它只说明"连接异常关闭"，
 * 而用户需要知道的是该去启动 MCP server。
 */
function describeConnection(state: string, detail?: string): { text: string; danger: boolean } {
  if (state === 'connected') {
    return { text: 'MCP server 已接入，agent 可以调用工具了。', danger: false }
  }
  if (state === 'connecting') {
    return { text: '正在连接 MCP server…', danger: false }
  }
  if (state === 'pairing_required') {
    return { text: detail ?? '需要配对码。', danger: true }
  }
  if (detail?.includes('手动断开')) {
    return { text: '已手动断开。点「连接」可重新接入。', danger: false }
  }
  return { text: '连不上 MCP server。确认它已经启动，或检查上面的地址是否一致。', danger: true }
}

async function call(request: PopupRequest): Promise<PopupStatus> {
  const response = await chrome.runtime.sendMessage({ [POPUP_CHANNEL]: request }) as PopupResponse
  if ('error' in response) throw new Error(response.error)
  return response
}

export default function App() {
  const [status, setStatus] = useState<PopupStatus | null>(null)
  const [urlDraft, setUrlDraft] = useState('')
  const [secretDraft, setSecretDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 用户正在输入时不要被轮询回来的值覆盖；慢轮询也不能重叠堆积。
  const editing = useRef(false)
  const refreshing = useRef(false)

  const refresh = useCallback(async () => {
    if (refreshing.current) return
    refreshing.current = true
    try {
      const next = await call({ kind: 'status' })
      setStatus(next)
      setError(null)
      if (!editing.current) {
        setUrlDraft(next.settings.bridgeUrl)
        setSecretDraft(next.settings.pairingSecret)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      refreshing.current = false
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 2000)
    return () => clearInterval(timer)
  }, [refresh])

  const run = async (request: PopupRequest) => {
    setBusy(true)
    try {
      setStatus(await call(request))
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const requestAllUrls = async () => {
    setBusy(true)
    try {
      // permissions.request 必须直接位于 popup 点击的 user gesture 中，不能经 service worker 转发。
      const granted = await chrome.permissions.request({ origins: ['<all_urls>'] })
      if (!granted) throw new Error('未授予全站访问权限')
      setError(null)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!status) return <div className="app app--loading">{error ? `加载失败：${error}` : '加载中…'}</div>

  const { connection, settings, log, tabs, unmanagedCount, hasAllUrls } = status
  const meta = STATE_META[connection.state] ?? { label: connection.state, tone: 'neutral' as Tone }
  const connected = connection.state === 'connected'
  const hint = describeConnection(connection.state, connection.detail)

  return (
    <div className="app">
      <header className="topbar">
        <h1>Agent Bridge</h1>
        <span className={`badge badge--${meta.tone}`}>
          <span className="badge__dot" />
          {meta.label}
        </span>
      </header>

      {error && <p className="hint hint--danger">{error}</p>}

      <div className="stack">
        <section className="card">
          <div className="field">
            <label className="field__label" htmlFor="bridge-url">
              MCP 服务地址
            </label>
            <div className="field__row">
              <input
                id="bridge-url"
                className="input"
                value={urlDraft}
                spellCheck={false}
                onFocus={() => {
                  editing.current = true
                }}
                onBlur={() => {
                  editing.current = false
                }}
                onChange={(e) => setUrlDraft(e.target.value)}
              />
              <button
                className="btn btn--solid"
                disabled={busy || urlDraft.trim() === settings.bridgeUrl}
                onClick={() => {
                  editing.current = false
                  void run({ kind: 'setSettings', patch: { bridgeUrl: urlDraft.trim() } })
                }}
              >
                保存
              </button>
            </div>
          </div>

          <p className={hint.danger ? 'hint hint--danger' : 'hint'}>{hint.text}</p>

          {connection.state === 'pairing_required' && (
            <div className="field">
              <label className="field__label" htmlFor="pairing-secret">
                配对码
              </label>
              <div className="field__row">
                <input
                  id="pairing-secret"
                  className="input"
                  type="password"
                  placeholder="~/.agent-bridge/pairing-secret 的内容"
                  value={secretDraft}
                  spellCheck={false}
                  onFocus={() => {
                    editing.current = true
                  }}
                  onBlur={() => {
                    editing.current = false
                  }}
                  onChange={(e) => setSecretDraft(e.target.value)}
                />
                <button
                  className="btn btn--solid"
                  disabled={busy || secretDraft.trim().length < 16}
                  onClick={() => {
                    editing.current = false
                    void run({ kind: 'setSettings', patch: { pairingSecret: secretDraft.trim() } })
                  }}
                >
                  配对
                </button>
              </div>
              <p className="hint">
                在终端执行 <code>cat ~/.agent-bridge/pairing-secret</code> 查看（首次启动 MCP server 时自动生成）。
              </p>
            </div>
          )}

          <div className="conn__foot">
            {/* 连接/断开即持久化意愿：手动断开后 alarm 不会再把它拉起来。 */}
            {connected ? (
              <button
                className="btn btn--outline"
                disabled={busy}
                onClick={() => void run({ kind: 'disconnect' })}
              >
                断开
              </button>
            ) : (
              <button
                className="btn btn--primary"
                disabled={busy || connection.state === 'connecting'}
                onClick={() => void run({ kind: 'connect' })}
              >
                连接
              </button>
            )}
          </div>
        </section>

        <section className="card">
          <div className="card__head">
            <h2 className="card__title">受管 ChatGPT 标签页</h2>
            <span className="badge badge--neutral badge--count">{tabs.length}</span>
          </div>
          {tabs.length === 0 ? (
            <p className="empty">还没有受管的 ChatGPT 页面。agent 调用 chatgpt_open 时会自动开一个。</p>
          ) : (
            <ul className="tabs">
              {tabs.map((tab) => (
                <li key={tab.tabId}>
                  <span className="tabs__title">{tab.title || tab.url}</span>
                  <span className="tabs__id">#{tab.tabId}</span>
                </li>
              ))}
            </ul>
          )}
          {unmanagedCount > 0 && (
            <p className="hint">另有 {unmanagedCount} 个组外 ChatGPT 页面，不会被 Agent Bridge 复用、整理或显示详情。</p>
          )}
          {status.cleanupResult && (
            <p className="hint">
              已整理：关闭空白页 {status.cleanupResult.closedBlank} 个、重复页 {status.cleanupResult.closedDuplicate} 个
              {status.cleanupResult.skippedBusy > 0 ? `，跳过忙碌 ${status.cleanupResult.skippedBusy} 个` : ''}
              {(status.cleanupResult.unknownClosures ?? 0) > 0
                ? `；另有 ${status.cleanupResult.unknownClosures} 个关闭请求已发出但结果未确认，请核对分组状态`
                : ''}
              {status.cleanupResult.timedOut ? '；预算耗尽，还有页面没处理，可以再点一次' : ''}
            </p>
          )}
          {tabs.length > 1 && (
            <button className="btn btn--outline btn--block" disabled={busy} onClick={() => void run({ kind: 'cleanup' })}>
              整理标签页
            </button>
          )}
        </section>

        <section className="card">
          <div className="card__head">
            <h2 className="card__title">通用页面权限</h2>
            <span className={`badge ${hasAllUrls ? 'badge--success' : 'badge--neutral'}`}>
              {hasAllUrls ? '已授权' : '未授权'}
            </span>
          </div>
          {!hasAllUrls && (
            <>
              <p className="hint">page.text / page.click 目前只能作用于 ChatGPT 域。</p>
              <button
                className="btn btn--outline btn--block"
                disabled={busy}
                onClick={() => void requestAllUrls()}
              >
                授予全站权限
              </button>
            </>
          )}
        </section>

        <section className="card">
          <div className="card__head">
            <h2 className="card__title">运行日志</h2>
            <button className="link" disabled={busy || log.length === 0} onClick={() => void run({ kind: 'clearLog' })}>
              清空
            </button>
          </div>
          <ul className="log">
            {log.length === 0 && <li className="empty">暂无记录</li>}
            {[...log].reverse().map((entry, i) => (
              <li key={`${entry.ts}-${i}`} className={entry.level}>
                <time>{new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false })}</time>
                <span className="log__msg">{entry.message}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  )
}
