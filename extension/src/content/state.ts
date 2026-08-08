// 带扩展名是为了让 scripts/test-state.mjs 能用 Node 直接加载本模块做回归测试。
import { ChatState } from '../shared/protocol.ts'
import { SELECTORS, isVisible, queryAllFirst, queryFirst } from './selectors.ts'

/**
 * 页面状态判定。
 *
 * 单独成模块是为了能在 jsdom 里测 —— 这套判据决定 chatgpt_wait_reply 会不会永远等下去，
 * 而它踩过一次实打实的坑：只看「停止按钮是否可见」时，ChatGPT 在回复结束后把
 * #composer-submit-button 的 data-testid="stop-button" 留在了 DOM 里，
 * 于是状态永远停在 generating，等待方等到超时也拿不到已经写完的回复。
 */

/**
 * 本轮回复是否已经收尾。
 *
 * 判据是「每条助手回复都已挂上复制等操作按钮」：这些按钮只在一轮结束后出现，
 * 正在生成的那一条不会有。用计数而不是 DOM 层级关系，是因为 ChatGPT 改过容器结构
 * （早期的 article[data-testid^="conversation-turn"] 现在已经不存在了）。
 */
export function repliesSettled(): boolean {
  const replies = queryAllFirst(SELECTORS.assistantMessage).length
  if (replies === 0) return false
  return queryAllFirst(SELECTORS.turnAction).length >= replies
}

export function isGenerating(streamFailed = false): boolean {
  // 承载本轮回复的流式接口已经失败：这一轮确定结束了，停止按钮留没留着都不算数。
  // 没有这一条，页面会一直挂在 generating，等待方空等到超时（实测 40 分钟 0 输出）。
  if (streamFailed) return false
  // 停止按钮消失是充分的结束信号，但它留着不代表还在生成，所以要再交叉验证一次。
  if (!isVisible(queryFirst(SELECTORS.stopButton))) return false
  return !repliesSettled()
}

export function detectState(
  pathname: string,
  readyState: DocumentReadyState,
  streamFailed = false,
): ChatState {
  if (pathname.startsWith('/auth')) return ChatState.LOGIN_REQUIRED
  // 登录入口在已登录页面也可能留在 DOM 里，必须以「可见」为准，否则会误判。
  if (isVisible(queryFirst(SELECTORS.loginHint))) return ChatState.LOGIN_REQUIRED
  if (isGenerating(streamFailed)) return ChatState.GENERATING
  if (readyState !== 'complete') return ChatState.LOADING
  if (!queryFirst(SELECTORS.composer)) return ChatState.LOADING
  return ChatState.IDLE
}
