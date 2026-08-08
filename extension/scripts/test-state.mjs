// 页面状态判据的回归测试。
//
// 这套判据决定 chatgpt_wait_reply 会不会永远等下去。真实环境里踩过一次：
// ChatGPT 在回复结束后把 #composer-submit-button 的 data-testid="stop-button"
// 留在了 DOM 里，只看停止按钮的旧判据于是永远返回 generating，
// 等待方等到超时也拿不到那条早已写完的回复。
//
//   node --test scripts/test-state.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body></body>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.Node = dom.window.Node
globalThis.getComputedStyle = dom.window.getComputedStyle

// jsdom 不做布局，getClientRects 恒为空，会让 isVisible 永远返回 false。
// 这里让它以 hidden 属性为准，够表达「可见 / 不可见」两种状态。
dom.window.Element.prototype.getClientRects = function () {
  return this.hasAttribute('hidden') ? [] : [{ width: 10, height: 10 }]
}

const { isGenerating, repliesSettled, detectState } = await import('../src/content/state.ts')

const COMPOSER = '<div id="prompt-textarea" contenteditable="true"></div>'
const STOP = '<button data-testid="stop-button" id="composer-submit-button"></button>'
const COPY = '<button data-testid="copy-turn-action-button"></button>'
const reply = (text) => `<div data-message-author-role="assistant">${text}</div>`

function render(html) {
  document.body.innerHTML = html
}

test('停止按钮残留但每条回复都已收尾时，不算生成中', () => {
  // 本次真实故障的复现：回复写完了，stop-button 却还在 DOM 里。
  render(COMPOSER + STOP + reply('我是 GPT-5.6 Pro。') + COPY)
  assert.equal(repliesSettled(), true)
  assert.equal(isGenerating(), false, '有复制按钮就说明这一轮已经结束')
})

test('最后一条回复还没挂上操作按钮时，算生成中', () => {
  // 两条助手回复但只有一个复制按钮 —— 新的那条还在写。
  render(COMPOSER + STOP + reply('上一轮') + COPY + reply('正在生成'))
  assert.equal(repliesSettled(), false)
  assert.equal(isGenerating(), true)
})

test('停止按钮不存在时一律不算生成中', () => {
  render(COMPOSER + reply('已完成'))
  assert.equal(isGenerating(), false)
})

test('还没有任何助手回复时不算收尾', () => {
  render(COMPOSER + STOP)
  assert.equal(repliesSettled(), false)
  assert.equal(isGenerating(), true, '刚发出去、回复还没渲染出来，属于生成中')
})

test('隐藏的停止按钮不参与判断', () => {
  render(COMPOSER + '<button data-testid="stop-button" hidden></button>' + reply('x'))
  assert.equal(isGenerating(), false)
})

test('auth 路径判为需要登录', () => {
  render(COMPOSER)
  assert.equal(detectState('/auth/login', 'complete'), 'login_required')
})

test('可见的登录入口判为需要登录', () => {
  render('<a href="/auth/login">登录</a>')
  assert.equal(detectState('/', 'complete'), 'login_required')
})

test('隐藏的登录入口不误判', () => {
  // 已登录页面也可能把登录入口留在 DOM 里。
  render(COMPOSER + '<a href="/auth/login" hidden>登录</a>' + reply('x') + COPY)
  assert.equal(detectState('/', 'complete'), 'idle')
})

test('输入框还没出现时判为加载中', () => {
  render('<div></div>')
  assert.equal(detectState('/', 'complete'), 'loading')
})

test('文档未就绪时判为加载中', () => {
  render(COMPOSER)
  assert.equal(detectState('/', 'loading'), 'loading')
})

test('流式接口失败时不再报生成中——哪怕停止按钮还挂在 DOM 上', () => {
  document.body.innerHTML = `
    <div id="prompt-textarea"></div>
    <button data-testid="stop-button">停止</button>
    <div role="alert">Something went wrong.</div>
  `
  // 只看 DOM 的旧判据：停止按钮可见且没有已收尾的回复 → generating，会一直空等。
  assert.equal(detectState('/c/abc', 'complete'), 'generating')
  // 网络层证据介入后：这一轮确定死了。
  assert.equal(detectState('/c/abc', 'complete', true), 'idle')
})

test('正常空闲状态', () => {
  render(COMPOSER + reply('已完成') + COPY)
  assert.equal(detectState('/', 'complete'), 'idle')
})
