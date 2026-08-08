// 工具层的单元回归测试：用假 Backend 直接驱动 registerTools，覆盖那些
// 端到端冒烟测试很难稳定复现的时序判据（基线身份、旧回复过滤、硬截止、断连语义）。
// 不需要 Chrome，也不起进程：node --test scripts/test-tools.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ActionName, ChatState, ErrorCode } from '../../shared/protocol.ts'
import { BridgeError } from '../src/errors.ts'
import { registerTools } from '../src/tools.ts'

/** 只记录 handler 的最小 McpServer 替身。 */
function fakeServer() {
  const tools = new Map()
  return {
    tools,
    registerTool(name, _config, handler) {
      tools.set(name, handler)
    },
    call(name, args = {}) {
      const handler = tools.get(name)
      if (!handler) throw new Error(`未注册的工具：${name}`)
      return handler(args, {})
    },
  }
}

/**
 * 假后端：responders 按动作名给出实现，可以是值也可以是抛错的函数。
 * calls 记录调用序列，用于断言「deadline 之后不再追加 RPC」。
 */
function fakeBridge(responders, { connected = true } = {}) {
  const calls = []
  return {
    calls,
    connected,
    async call(action, params, timeoutMs) {
      calls.push({ action, params, timeoutMs, at: Date.now() })
      const responder = responders[action]
      if (responder === undefined) throw new BridgeError(ErrorCode.UNSUPPORTED_ACTION, `没有配置 ${action}`)
      return typeof responder === 'function' ? responder(params, calls.length) : responder
    },
    stop() {},
  }
}

function textOf(result) {
  return result.content.map((part) => part.text).join('\n')
}

test('不传 conversation 发送后，按返回的会话 id 等待仍能识别出旧回复', async () => {
  const server = fakeServer()
  const bridge = fakeBridge({
    [ActionName.CHAT_STATUS]: { state: ChatState.IDLE, messageCount: 2, url: 'https://chatgpt.com/' },
    [ActionName.CHAT_LAST_MESSAGE]: {
      role: 'assistant', text: '上一轮的旧回复', codeBlocks: [], complete: true, messageCount: 2,
    },
    [ActionName.CHAT_SEND]: { submitted: true, chars: 3, operationId: 'op' },
    [ActionName.CHAT_LINK]: { url: 'https://chatgpt.com/c/abcd1234', conversationId: 'abcd1234' },
  })
  registerTools(server, bridge)

  await server.call('chatgpt_send', { text: '问题' })
  // 页面还没渲染出新回复：status 短暂 idle、读到的仍是上一轮正文。
  // 预算要够连续两轮采样——否则「两轮稳定」本身就会挡住，测不出基线是否生效。
  const waited = await server.call('chatgpt_wait_reply', {
    timeout_seconds: 5,
    poll_seconds: 1,
    conversation: 'abcd1234',
  })

  assert.match(textOf(waited), /回复尚未完成/)
  assert.doesNotMatch(textOf(waited), /上一轮的旧回复/)
})

test('新回复与上一轮正文完全相同时，靠消息计数认出它是新的', async () => {
  const server = fakeServer()
  let sent = false
  const bridge = fakeBridge({
    [ActionName.CHAT_STATUS]: () => ({
      state: ChatState.IDLE,
      messageCount: sent ? 4 : 2,
      url: 'https://chatgpt.com/c/abcd1234',
    }),
    [ActionName.CHAT_LAST_MESSAGE]: () => ({
      role: 'assistant', text: 'OK', codeBlocks: [], complete: true, messageCount: sent ? 4 : 2,
    }),
    [ActionName.CHAT_SEND]: () => {
      sent = true
      return { submitted: true, chars: 2, operationId: 'op' }
    },
    [ActionName.CHAT_LINK]: { url: 'https://chatgpt.com/c/abcd1234', conversationId: 'abcd1234' },
  })
  registerTools(server, bridge)

  await server.call('chatgpt_send', { text: '请回 OK', conversation: 'abcd1234' })
  const waited = await server.call('chatgpt_wait_reply', {
    timeout_seconds: 5,
    poll_seconds: 1,
    conversation: 'abcd1234',
  })
  assert.match(textOf(waited), /收到完整回复/)
  assert.match(textOf(waited), /OK/)
})

test('timeout_seconds 不大于 poll_seconds 时不会丢掉已经读到的完整回复', async () => {
  const server = fakeServer()
  const bridge = fakeBridge({
    [ActionName.CHAT_STATUS]: { state: ChatState.IDLE, messageCount: 4, url: 'https://chatgpt.com/c/abcd1234' },
    [ActionName.CHAT_LAST_MESSAGE]: {
      role: 'assistant', text: '本轮完整回复', codeBlocks: [], complete: true, messageCount: 4,
    },
    [ActionName.CHAT_LINK]: { url: 'https://chatgpt.com/c/abcd1234', conversationId: 'abcd1234' },
  })
  registerTools(server, bridge)

  const startedAt = Date.now()
  const waited = await server.call('chatgpt_wait_reply', {
    timeout_seconds: 1,
    poll_seconds: 60,
    conversation: 'abcd1234',
  })
  assert.match(textOf(waited), /本轮完整回复/)
  assert.ok(Date.now() - startedAt < 3_000, '不能睡满 poll_seconds')
})

test('等待期间扩展断连时报错，而不是伪装成「仍在生成」', async () => {
  const server = fakeServer()
  const bridge = fakeBridge({
    [ActionName.CHAT_STATUS]: () => {
      throw new BridgeError(ErrorCode.NOT_CONNECTED, '扩展已断开')
    },
  })
  registerTools(server, bridge)

  const waited = await server.call('chatgpt_wait_reply', { timeout_seconds: 2, poll_seconds: 1 })
  assert.equal(waited.isError, true)
  assert.match(textOf(waited), /扩展已断开/)
})

test('硬截止后不再追加页面 RPC', async () => {
  const server = fakeServer()
  const bridge = fakeBridge({
    [ActionName.CHAT_STATUS]: { state: ChatState.GENERATING, messageCount: 3, url: 'https://chatgpt.com/c/abcd1234' },
  })
  registerTools(server, bridge)

  const deadline = Date.now() + 1_000
  await server.call('chatgpt_wait_reply', { timeout_seconds: 1, poll_seconds: 1, conversation: 'abcd1234' })
  assert.equal(
    bridge.calls.filter((call) => call.at > deadline).length,
    0,
    'deadline 之后不得再发起页面 RPC',
  )
  assert.equal(
    bridge.calls.filter((call) => call.timeoutMs !== undefined && call.timeoutMs <= 0).length,
    0,
    '不允许用非正预算发起调用',
  )
})

test('首次 session 查询后断连，status 报 connected:false 而不是拿旧快照充数', async () => {
  const server = fakeServer()
  const bridge = fakeBridge({
    [ActionName.SESSION_STATUS]: { tabs: [{ tabId: 1, url: 'https://chatgpt.com/', title: '', active: true }], extensionVersion: 'x' },
    [ActionName.CHAT_STATUS]: () => {
      throw new BridgeError(ErrorCode.NOT_CONNECTED, '扩展已断开')
    },
  })
  registerTools(server, bridge)

  const status = JSON.parse(textOf(await server.call('chatgpt_status', {})))
  assert.equal(status.connected, false)
})

test('显式 conversation 下二次 session 刷新失败不覆盖已取得的页面状态', async () => {
  const server = fakeServer()
  let sessionCalls = 0
  const bridge = fakeBridge({
    [ActionName.SESSION_STATUS]: () => {
      sessionCalls += 1
      if (sessionCalls > 1) throw new BridgeError(ErrorCode.TIMEOUT, '刷新超时')
      return { tabs: [], extensionVersion: 'x' }
    },
    [ActionName.CHAT_STATUS]: { state: ChatState.IDLE, messageCount: 2, url: 'https://chatgpt.com/c/abcd1234' },
  })
  registerTools(server, bridge)

  const status = JSON.parse(textOf(await server.call('chatgpt_status', { conversation: 'abcd1234' })))
  assert.equal(status.connected, true)
  assert.equal(status.page.state, ChatState.IDLE)
})

test('page_* 同时收到 tabId 和 conversation 时拒绝执行', async () => {
  const server = fakeServer()
  const bridge = fakeBridge({ [ActionName.PAGE_CLICK]: { clicked: true } })
  registerTools(server, bridge)

  const result = await server.call('page_click', { tabId: 7, conversation: 'abcd1234', selector: '#go' })
  assert.equal(result.isError, true)
  assert.equal(bridge.calls.length, 0, '目标冲突时不能把动作发下去')
})

test('发送前读旧回复超时不会被当成「没有旧回复」', async () => {
  const server = fakeServer()
  const bridge = fakeBridge({
    [ActionName.CHAT_STATUS]: { state: ChatState.IDLE, messageCount: 2, url: 'https://chatgpt.com/c/abcd1234' },
    [ActionName.CHAT_LAST_MESSAGE]: () => {
      throw new BridgeError(ErrorCode.TIMEOUT, '页面渲染探测超时')
    },
    [ActionName.CHAT_SEND]: { submitted: true, chars: 2, operationId: 'op' },
    [ActionName.CHAT_LINK]: { url: 'https://chatgpt.com/c/abcd1234', conversationId: 'abcd1234' },
  })
  registerTools(server, bridge)
  await server.call('chatgpt_send', { text: '问题', conversation: 'abcd1234' })

  // 计数没涨：即使读到 complete 的正文，也只能判定成上一轮的旧回复。
  const stale = fakeBridge({
    [ActionName.CHAT_STATUS]: { state: ChatState.IDLE, messageCount: 2, url: 'https://chatgpt.com/c/abcd1234' },
    [ActionName.CHAT_LAST_MESSAGE]: {
      role: 'assistant', text: '旧回复', codeBlocks: [], complete: true, messageCount: 2,
    },
  })
  const server2 = fakeServer()
  registerTools(server2, stale)
  const waited = await server2.call('chatgpt_wait_reply', {
    timeout_seconds: 5,
    poll_seconds: 1,
    conversation: 'abcd1234',
  })
  assert.match(textOf(waited), /回复尚未完成/)
  assert.doesNotMatch(textOf(waited), /旧回复/)
})
