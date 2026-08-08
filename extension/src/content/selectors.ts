/**
 * ChatGPT 的 DOM 会改版，所有选择器集中在这里，坏了只改这个文件。
 * 每一项都是候选列表，按可靠性从高到低排，命中第一个就用。
 */
export const SELECTORS = {
  /** 输入框。新版是 ProseMirror contenteditable，老版是 textarea，两者都要兼容。 */
  composer: [
    '#prompt-textarea',
    'div.ProseMirror[contenteditable="true"]',
    'form div[contenteditable="true"]',
    'textarea[data-id]',
    'form textarea',
  ],
  sendButton: [
    'button[data-testid="send-button"]',
    'button[aria-label="Send prompt"]',
    'button[aria-label*="Send"]',
    'form button[type="submit"]',
  ],
  /** 停止按钮只在流式输出时存在，是判断「正在生成」最直接的信号。 */
  stopButton: [
    'button[data-testid="stop-button"]',
    'button[aria-label="Stop streaming"]',
    'button[aria-label*="Stop"]',
  ],
  fileInput: ['input[type="file"]'],
  /** 会话里的每一轮消息。 */
  turn: ['article[data-testid^="conversation-turn"]', '[data-message-author-role]'],
  assistantMessage: ['[data-message-author-role="assistant"]'],
  /** 用户消息轮次——发送确认数它比看停止按钮可靠（按钮会残留，消息节点不会说谎）。 */
  userMessage: ['[data-message-author-role="user"]'],
  /** 正文容器，排除头像、操作按钮等外围结构。 */
  markdownBody: ['.markdown', '[data-message-content]'],
  /**
   * 回复结束后才会挂到该轮消息上的操作按钮。
   * 这是判断「本轮生成是否结束」最可靠的信号 —— 停止按钮会在结束后残留在 DOM 里。
   */
  turnAction: [
    '[data-testid="copy-turn-action-button"]',
    '[data-testid$="copy-turn-action-button"]',
    'button[aria-label="复制消息"]',
    'button[aria-label="Copy"]',
  ],
  /**
   * 页面自己弹出的错误横幅 / toast。
   * 它不等于「生成失败」——"无法加载订阅" 这类旁路接口报错也长这样，
   * 所以只作为诊断信息回报，是否致命由网络层信号决定。
   */
  errorBanner: [
    '[role="alert"]',
    '[data-testid="toast-root"]',
    '[data-testid$="-toast"]',
  ],
  /** 出现这些说明登录态没了，需要人工处理，agent 不应该自己去点。 */
  loginHint: [
    'a[href*="/auth/login"]',
    'button[data-testid="login-button"]',
    '[data-testid="mobile-login-button"]',
  ],
} as const

export function queryFirst<T extends Element = HTMLElement>(candidates: readonly string[]): T | null {
  for (const selector of candidates) {
    const el = document.querySelector<T>(selector)
    if (el) return el
  }
  return null
}

export function queryAllFirst<T extends Element = HTMLElement>(candidates: readonly string[]): T[] {
  for (const selector of candidates) {
    const nodes = document.querySelectorAll<T>(selector)
    if (nodes.length > 0) return Array.from(nodes)
  }
  return []
}

/** 元素可见才算数：ChatGPT 会把一些按钮留在 DOM 里但隐藏起来。 */
export function isVisible(el: Element | null): el is HTMLElement {
  if (!el) return false
  const html = el as HTMLElement
  if (html.hidden) return false
  const style = getComputedStyle(html)
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
  return html.getClientRects().length > 0
}
