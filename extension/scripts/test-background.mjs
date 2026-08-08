// background 动作的 Chrome API mock 回归测试。
// 覆盖 page.* 的队列/稳定选择器/点击语义，以及 cleanup 的所有权与忙碌保护。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.com/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.Node = dom.window.Node
globalThis.Element = dom.window.Element
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.MouseEvent = dom.window.MouseEvent
globalThis.PointerEvent = dom.window.MouseEvent
dom.window.PointerEvent = dom.window.MouseEvent

function eventSource() {
  const listeners = new Set()
  // 模块加载时注册的监听器在真实 service worker 里是常驻的，用例之间不该被清掉；
  // clear() 只回收单个用例产生的监听器（比如 trackNavigation 注册的那些）。
  let baseline = new Set()
  return {
    addListener(listener) {
      listeners.add(listener)
    },
    removeListener(listener) {
      listeners.delete(listener)
    },
    emit(...args) {
      for (const listener of [...listeners]) listener(...args)
    },
    markBaseline() {
      baseline = new Set(listeners)
    },
    clear() {
      listeners.clear()
      for (const listener of baseline) listeners.add(listener)
    },
  }
}

function storageArea(store) {
  return {
    async get(keys) {
      if (keys === null || keys === undefined) return Object.fromEntries(store)
      if (typeof keys === 'string') return store.has(keys) ? { [keys]: store.get(keys) } : {}
      if (Array.isArray(keys)) {
        return Object.fromEntries(keys.filter((key) => store.has(key)).map((key) => [key, store.get(key)]))
      }
      const result = { ...keys }
      for (const key of Object.keys(keys)) {
        if (store.has(key)) result[key] = store.get(key)
      }
      return result
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) store.set(key, value)
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key)
    },
  }
}

const localStore = new Map()
const sessionStore = new Map()
const tabs = new Map()
const groups = new Map()
const statusByTab = new Map()
const sentStatusParams = []
const onUpdated = eventSource()
const onRemoved = eventSource()
let executeCount = 0

const chromeMock = {
  storage: {
    local: storageArea(localStore),
    session: storageArea(sessionStore),
  },
  permissions: {
    async contains() {
      return true
    },
  },
  runtime: {
    getManifest() {
      return { version: 'test', content_scripts: [{ js: ['content.js'] }] }
    },
  },
  tabGroups: {
    async get(groupId) {
      const group = groups.get(groupId)
      if (!group) throw new Error('No group')
      return { ...group }
    },
    async query() {
      return [...groups.values()].map((group) => ({ ...group }))
    },
    async update(groupId, patch) {
      const group = groups.get(groupId)
      if (!group) throw new Error('No group')
      Object.assign(group, patch)
      return { ...group }
    },
  },
  tabs: {
    onUpdated,
    onRemoved,
    async get(tabId) {
      const tab = tabs.get(tabId)
      if (!tab) throw new Error('No tab')
      return { ...tab }
    },
    async query(query) {
      let values = [...tabs.values()]
      if (query.groupId !== undefined) values = values.filter((tab) => tab.groupId === query.groupId)
      if (query.url !== undefined) {
        values = values.filter((tab) =>
          tab.url?.startsWith('https://chatgpt.com/') || tab.url?.startsWith('https://chat.openai.com/'),
        )
      }
      return values.map((tab) => ({ ...tab }))
    },
    async remove(tabId) {
      if (!tabs.has(tabId)) throw new Error('No tab')
      tabs.delete(tabId)
      queueMicrotask(() => onRemoved.emit(tabId, { windowId: 1, isWindowClosing: false }))
    },
    async sendMessage(tabId, message) {
      if (message.action === 'chat.status') {
        sentStatusParams.push({ tabId, params: message.params })
        const state = statusByTab.get(tabId) ?? 'idle'
        return {
          ok: true,
          result: {
            state,
            messageCount: 1,
            url: tabs.get(tabId)?.url ?? '',
          },
        }
      }
      if (message.action === 'chat.lastMessage') {
        return {
          ok: true,
          result: {
            role: 'assistant',
            text: '回复正文',
            codeBlocks: [],
            complete: true,
            messageCount: 2,
          },
        }
      }
      throw new Error(`Unsupported message: ${message.action}`)
    },
    async group() {
      throw new Error('Unexpected group call')
    },
    async ungroup() {},
  },
  scripting: {
    async executeScript(details) {
      executeCount += 1
      const result = details.func(...(details.args ?? []))
      // page.click 会预注册导航 tracker；模拟点击后页面经历 loading → complete。
      if (String(details.func).includes('pointerdown')) {
        queueMicrotask(() => {
          onUpdated.emit(details.target.tabId, { status: 'loading' })
          onUpdated.emit(details.target.tabId, { status: 'complete' })
        })
      }
      return [{ frameId: 0, result }]
    },
  },
}

globalThis.chrome = chromeMock

const { ActionName, ChatState, ErrorCode } = await import('../../shared/protocol.ts')
const { BridgeError } = await import('../src/shared/errors.ts')
const { dispatch, recoverManagedTabs } = await import('../src/background/actions.ts')
const {
  injectionFailures,
  navDrains,
  persistFence,
  poisonedTabs,
  poisonTabs,
  recoveringTabs,
  writeDrains,
} = await import('../src/background/tabs.ts')

// 上面的导入会注册模块级监听器（例如「重新加载完成就遗忘注入失败」），保住它们。
onUpdated.markBaseline()
onRemoved.markBaseline()

function addTab(tab) {
  tabs.set(tab.id, {
    windowId: 1,
    active: false,
    status: 'complete',
    groupId: -1,
    title: '',
    ...tab,
  })
}

function manageGroup(groupId, tabIds) {
  groups.set(groupId, {
    id: groupId,
    windowId: 1,
    title: 'Agent Bridge',
    color: 'green',
    collapsed: false,
  })
  localStore.set('managedGroups', {
    1: { groupId, tabIds },
  })
}

beforeEach(() => {
  localStore.clear()
  sessionStore.clear()
  tabs.clear()
  groups.clear()
  statusByTab.clear()
  sentStatusParams.length = 0
  executeCount = 0
  document.body.innerHTML = ''
  navDrains.clear()
  writeDrains.clear()
  poisonedTabs.clear()
  recoveringTabs.clear()
  injectionFailures.clear()
  onUpdated.clear()
  onRemoved.clear()
})

test('page.text 等待现存导航 drain 后才读取', async () => {
  addTab({ id: 1, url: 'https://example.com/', active: true })
  document.body.innerHTML = '<main>drain 完成后的正文</main>'

  let release
  const blocker = new Promise((resolve) => { release = resolve })
  navDrains.set(1, blocker)
  const reading = dispatch(
    ActionName.PAGE_TEXT,
    { tabId: 1 },
    10_000,
    undefined,
    Date.now() + 10_000,
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(executeCount, 0, '导航未收尾时不应注入读取脚本')

  navDrains.delete(1)
  release()
  const result = await reading
  assert.match(result.text, /drain 完成后的正文/)
  assert.equal(executeCount, 1)
})

test('page.query 为重复元素生成可回喂的唯一选择器', async () => {
  addTab({ id: 2, url: 'https://example.com/', active: true })
  document.body.innerHTML = '<section><button>第一项</button><button>第二项</button></section>'

  const result = await dispatch(ActionName.PAGE_QUERY, { tabId: 2, selector: 'button' }, 10_000)
  assert.equal(result.count, 2)
  assert.notEqual(result.elements[0].selector, result.elements[1].selector)
  assert.equal(document.querySelector(result.elements[0].selector)?.textContent, '第一项')
  assert.equal(document.querySelector(result.elements[1].selector)?.textContent, '第二项')
})

test('page.click 使用 page.query 返回的选择器只点击目标元素', async () => {
  addTab({ id: 3, url: 'https://example.com/', active: true })
  document.body.innerHTML = '<section><button>第一项</button><button>第二项</button></section>'
  const buttons = [...document.querySelectorAll('button')]
  buttons.forEach((button) => {
    button.scrollIntoView = () => {}
  })
  let firstClicks = 0
  let secondClicks = 0
  buttons[0].addEventListener('click', () => { firstClicks += 1 })
  buttons[1].addEventListener('click', () => { secondClicks += 1 })

  const queried = await dispatch(ActionName.PAGE_QUERY, { tabId: 3, selector: 'button' }, 10_000)
  const clicked = await dispatch(
    ActionName.PAGE_CLICK,
    { tabId: 3, selector: queried.elements[1].selector },
    10_000,
  )
  assert.deepEqual(clicked, { clicked: true })
  assert.equal(firstClicks, 0)
  assert.equal(secondClicks, 1)
})

test('page.click 在页面报告首个指针事件后跨 deadline 时返回 OUTCOME_UNKNOWN', async () => {
  addTab({ id: 4, url: 'https://example.com/', active: true })
  const original = chromeMock.scripting.executeScript
  chromeMock.scripting.executeScript = async (details) => {
    queueMicrotask(() => {
      onUpdated.emit(details.target.tabId, { status: 'loading' })
      onUpdated.emit(details.target.tabId, { status: 'complete' })
    })
    return [{ frameId: 0, result: 'clicked-after-deadline' }]
  }

  await assert.rejects(
    dispatch(ActionName.PAGE_CLICK, { tabId: 4, selector: '#submit' }, 10_000),
    (err) => err instanceof BridgeError && err.code === ErrorCode.OUTCOME_UNKNOWN,
  )
  chromeMock.scripting.executeScript = original
})

test('chat.send 非断连拒绝后保留 write fence 并 poison 标签页', async () => {
  addTab({ id: 5, url: 'https://chatgpt.com/c/write1111-2222', groupId: 4 })
  manageGroup(4, [5])
  const originalSend = chromeMock.tabs.sendMessage
  chromeMock.tabs.sendMessage = async () => {
    throw new Error('message port closed before a response was received')
  }

  try {
    await assert.rejects(
      dispatch(ActionName.CHAT_SEND, { tabId: 5, text: '只发送一次' }, 10_000, undefined, Date.now() + 10_000),
      (err) => err instanceof BridgeError && err.code === ErrorCode.OUTCOME_UNKNOWN,
    )
    await new Promise((resolve) => setImmediate(resolve))

    const fenceKeys = [...sessionStore.keys()].filter((key) => key.startsWith('fence:5:'))
    assert.equal(fenceKeys.length, 1, '投递结果不明时必须保留 write fence')
    assert.equal(sessionStore.get(fenceKeys[0])?.kind, 'write')
    assert.equal(poisonedTabs.has(5), true)
    assert.equal(sessionStore.has('poison:5'), true)
  } finally {
    chromeMock.tabs.sendMessage = originalSend
  }
})

test('标签页关闭后清理该 tab 的全部 fence 和 poison', async () => {
  addTab({ id: 6, url: 'https://chatgpt.com/c/remove1111-2222', groupId: 4 })
  await persistFence(6, 'write')
  await poisonTabs([6])

  onRemoved.emit(6, { windowId: 1, isWindowClosing: false })
  await new Promise((resolve) => setImmediate(resolve))

  const tabKeys = [...sessionStore.keys()].filter((key) => key.startsWith('fence:6:') || key === 'poison:6')
  assert.deepEqual(tabKeys, [])
  assert.equal(poisonedTabs.has(6), false)
})

test('cleanup 只关闭受管组内的 ChatGPT 空白页，不碰误拖入的其他站点', async () => {
  addTab({ id: 10, url: 'https://chatgpt.com/', groupId: 5 })
  addTab({ id: 11, url: 'https://example.com/private', groupId: 5 })
  manageGroup(5, [10, 11])

  const result = await dispatch(ActionName.TABS_CLEANUP, {}, 10_000)
  assert.equal(result.closedBlank, 1)
  assert.equal(tabs.has(10), false)
  assert.equal(tabs.has(11), true, '非 ChatGPT 页面不能被 cleanup 删除')
  assert.deepEqual(result.kept, [], 'popup 结果不能暴露误拖入分组的其他站点')
})

test('cleanup 在后续关闭结果未知时仍返回此前的部分结果', async () => {
  addTab({ id: 20, url: 'https://chatgpt.com/', groupId: 6 })
  addTab({ id: 21, url: 'https://chatgpt.com/', groupId: 6 })
  manageGroup(6, [20, 21])
  const originalRemove = chromeMock.tabs.remove
  chromeMock.tabs.remove = async (tabId) => {
    if (tabId === 21) throw new Error('remove result unavailable')
    return originalRemove(tabId)
  }

  try {
    const result = await dispatch(ActionName.TABS_CLEANUP, {}, 10_000, undefined, Date.now() + 10_000)
    assert.equal(result.closedBlank, 1)
    assert.equal(result.unknownClosures, 1)
    assert.equal(tabs.has(20), false)
    assert.equal(tabs.has(21), true)
  } finally {
    chromeMock.tabs.remove = originalRemove
  }
})

test('cleanup 不关闭已探测为 loading 的重复副本', async () => {
  const url = 'https://chatgpt.com/c/aaaabbbb-cccc'
  addTab({ id: 30, url, groupId: 7 })
  addTab({ id: 31, url, groupId: 7 })
  manageGroup(7, [30, 31])
  statusByTab.set(30, ChatState.IDLE)
  statusByTab.set(31, ChatState.LOADING)

  const result = await dispatch(ActionName.TABS_CLEANUP, {}, 15_000)
  assert.equal(tabs.has(30), true, 'keeper 保留')
  assert.equal(tabs.has(31), true, '正在加载的副本不能被当成重复页关掉')
  assert.equal(result.closedDuplicate, 0)
  assert.equal(result.skippedBusy, 1)
})

test('cleanup 跨受管分组去重同一个会话', async () => {
  const url = 'https://chatgpt.com/c/dddd1111-2222'
  addTab({ id: 40, url, groupId: 8, windowId: 1 })
  addTab({ id: 41, url, groupId: 9, windowId: 2 })
  groups.set(8, { id: 8, windowId: 1, title: 'Agent Bridge', color: 'green', collapsed: false })
  groups.set(9, { id: 9, windowId: 2, title: 'Agent Bridge', color: 'green', collapsed: false })
  localStore.set('managedGroups', {
    1: { groupId: 8, tabIds: [40] },
    2: { groupId: 9, tabIds: [41] },
  })

  const result = await dispatch(ActionName.TABS_CLEANUP, {}, 15_000)
  assert.equal(result.closedDuplicate, 1, '两个窗口里的同一会话属于重复页')
  assert.equal(tabs.has(40) !== tabs.has(41), true, '只应保留其中一个')
})

test('page.click 能点击没有 HTMLElement.click 的 SVG 元素', async () => {
  addTab({ id: 50, url: 'https://example.com/', active: true })
  document.body.innerHTML = '<svg id="icon"><path d="M0 0"></path></svg>'
  const svg = document.querySelector('#icon')
  svg.scrollIntoView = () => {}
  // jsdom 的 SVGElement 没有 click()，与 Chromium 行为一致。
  assert.equal(typeof svg.click, 'undefined')
  let clicks = 0
  svg.addEventListener('click', () => { clicks += 1 })

  const clicked = await dispatch(ActionName.PAGE_CLICK, { tabId: 50, selector: '#icon' }, 10_000)
  assert.deepEqual(clicked, { clicked: true })
  assert.equal(clicks, 1)
})

test('等待导航屏障超过 deadline 时报确定的 TIMEOUT，而不是无界等待', async () => {
  addTab({ id: 60, url: 'https://example.com/', active: true })
  document.body.innerHTML = '<main>正文</main>'
  // 永不收尾的导航 drain：旧实现会一直等下去，直到上游先超时。
  navDrains.set(60, new Promise(() => {}))

  const startedAt = Date.now()
  await assert.rejects(
    dispatch(ActionName.PAGE_TEXT, { tabId: 60 }, 1_000, undefined, Date.now() + 1_000),
    (err) => err instanceof BridgeError && err.code === ErrorCode.TIMEOUT,
  )
  assert.ok(Date.now() - startedAt < 3_000)
  assert.equal(executeCount, 0, '超时的读动作不能再注入脚本')
  navDrains.delete(60)
})

test('补注入卡住不会无限期挂起读动作', async () => {
  addTab({ id: 70, url: 'https://chatgpt.com/c/eeee5555-6666', groupId: 11 })
  manageGroup(11, [70])
  const originalSend = chromeMock.tabs.sendMessage
  const originalExec = chromeMock.scripting.executeScript
  // 扩展更新后的僵尸页面：sendMessage 立即拒绝，executeScript 永不 settle
  //（Edge 的睡眠标签页实测就是这个表现）。
  chromeMock.tabs.sendMessage = async () => {
    throw new Error('Could not establish connection. Receiving end does not exist.')
  }
  chromeMock.scripting.executeScript = () => new Promise(() => {})

  try {
    const startedAt = Date.now()
    await assert.rejects(
      dispatch(ActionName.CHAT_STATUS, { tabId: 70 }, 4_000, undefined, Date.now() + 4_000),
      (err) => err instanceof BridgeError && err.code === ErrorCode.TAB_NOT_READY,
    )
    assert.ok(Date.now() - startedAt < 6_000, '必须在补注入预算内失败，而不是永久挂起')
  } finally {
    chromeMock.tabs.sendMessage = originalSend
    chromeMock.scripting.executeScript = originalExec
  }
})

test('扩展更新恢复会刷新受管页，并把结局分类记进日志', async () => {
  addTab({ id: 130, url: 'https://chatgpt.com/c/1111cccc-dddd', groupId: 17 })
  addTab({ id: 131, url: 'https://chatgpt.com/c/2222eeee-ffff', groupId: 17 })
  manageGroup(17, [130, 131])
  const reloaded = []
  chromeMock.tabs.reload = async (tabId) => {
    reloaded.push(tabId)
    queueMicrotask(() => {
      onUpdated.emit(tabId, { status: 'loading' })
      onUpdated.emit(tabId, { status: 'complete' })
    })
  }

  await recoverManagedTabs()

  assert.deepEqual(reloaded.sort((a, b) => a - b), [130, 131], '受管页应被自动刷新')
  const lines = (sessionStore.get('log') ?? []).map((entry) => entry.message)
  assert.ok(lines.some((line) => line.includes('开始刷新 2 个受管标签页')), `缺少开始日志：${lines.join(' | ')}`)
  assert.ok(lines.some((line) => line.includes('已刷新 2')), `缺少完成日志：${lines.join(' | ')}`)
})

test('tabs.reload 完成后移出受管分组的页面不返回详情', async () => {
  addTab({ id: 135, url: 'https://chatgpt.com/c/private1111-2222', title: '不应泄露', groupId: 19 })
  manageGroup(19, [135])
  const originalReload = chromeMock.tabs.reload
  chromeMock.tabs.reload = async (tabId) => {
    onUpdated.emit(tabId, { status: 'loading' })
    tabs.get(tabId).groupId = -1
    onUpdated.emit(tabId, { status: 'complete' })
  }

  try {
    await assert.rejects(
      dispatch(ActionName.TABS_RELOAD, { tabId: 135 }, 10_000, undefined, Date.now() + 10_000),
      (err) => err instanceof BridgeError
        && err.code === ErrorCode.NO_TAB
        && !err.message.includes('private1111-2222')
        && !err.message.includes('不应泄露'),
    )
  } finally {
    chromeMock.tabs.reload = originalReload
  }
})

test('页面「收得到消息却不应答」时，读动作会补注入后重试', async () => {
  addTab({ id: 120, url: 'https://chatgpt.com/c/dead1111-2222', groupId: 16 })
  manageGroup(16, [120])
  const originalSend = chromeMock.tabs.sendMessage
  const originalExec = chromeMock.scripting.executeScript
  let injected = false
  let attempts = 0
  // 扩展重载后的僵尸：消息被接收但永不回复；补注入之后才恢复应答。
  chromeMock.tabs.sendMessage = async (tabId, message) => {
    attempts += 1
    if (tabId === 120 && !injected) return new Promise(() => {})
    return originalSend(tabId, message)
  }
  chromeMock.scripting.executeScript = async (details) => {
    if (details.target?.tabId === 120 && details.files) {
      injected = true
      return [{ frameId: 0, result: null }]
    }
    return originalExec(details)
  }

  try {
    const result = await dispatch(ActionName.CHAT_LAST_MESSAGE, { tabId: 120 }, 20_000, undefined, Date.now() + 20_000)
    assert.equal(result.text, '回复正文')
    assert.equal(injected, true, '无响应也应触发补注入')
    assert.ok(attempts >= 2, '补注入后必须再试一次')
  } finally {
    chromeMock.tabs.sendMessage = originalSend
    chromeMock.scripting.executeScript = originalExec
  }
})

test('会话定位的探测用 probeOnly，真正的读动作不用', async () => {
  const url = 'https://chatgpt.com/c/abcd9999-0000'
  addTab({ id: 110, url, groupId: 15 })
  manageGroup(15, [110])

  await dispatch(ActionName.CHAT_LAST_MESSAGE, { conversation: 'abcd9999-0000' }, 10_000)

  const probes = sentStatusParams.filter((call) => call.params?.probeOnly === true)
  assert.equal(probes.length, 1, '定位探测必须跳过渲染推进，否则同一次调用要付两遍')
  assert.equal(probes[0].tabId, 110)
})

test('会话定位在副作用已发起后超时返回 OUTCOME_UNKNOWN', async () => {
  const url = 'https://chatgpt.com/c/effect1111-2222'
  addTab({ id: 115, url })
  groups.set(18, { id: 18, windowId: 1, title: '', color: 'grey', collapsed: false })
  const originalGroup = chromeMock.tabs.group
  let releaseGroup
  const groupBlocked = new Promise((resolve) => { releaseGroup = resolve })
  chromeMock.tabs.group = async ({ tabIds }) => {
    await groupBlocked
    tabs.get(tabIds).groupId = 18
    return 18
  }

  try {
    await assert.rejects(
      dispatch(ActionName.CHAT_LAST_MESSAGE, { conversation: 'effect1111-2222' }, 100, undefined, Date.now() + 100),
      (err) => err instanceof BridgeError && err.code === ErrorCode.OUTCOME_UNKNOWN,
    )
  } finally {
    releaseGroup()
    chromeMock.tabs.group = originalGroup
    await new Promise((resolve) => setImmediate(resolve))
  }
})

/** 让指定标签页表现为「渲染进程已冻结」：sendMessage 立即拒绝，注入永不返回。 */
function freezeTab(frozenIds) {
  const originalSend = chromeMock.tabs.sendMessage
  const originalExec = chromeMock.scripting.executeScript
  chromeMock.tabs.sendMessage = async (tabId, message) => {
    if (frozenIds.includes(tabId)) {
      throw new Error('Could not establish connection. Receiving end does not exist.')
    }
    return originalSend(tabId, message)
  }
  chromeMock.scripting.executeScript = (details) => {
    if (frozenIds.includes(details.target?.tabId)) return new Promise(() => {})
    return originalExec(details)
  }
  return () => {
    chromeMock.tabs.sendMessage = originalSend
    chromeMock.scripting.executeScript = originalExec
  }
}

test('注入失败会被记住，同一标签页不再重复付出注入超时', async () => {
  addTab({ id: 80, url: 'https://chatgpt.com/c/ffff7777-8888', groupId: 12 })
  manageGroup(12, [80])
  const restore = freezeTab([80])

  try {
    await assert.rejects(
      dispatch(ActionName.CHAT_STATUS, { tabId: 80 }, 4_000, undefined, Date.now() + 4_000),
      (err) => err instanceof BridgeError && err.code === ErrorCode.TAB_NOT_READY,
    )
    assert.equal(injectionFailures.has(80), true, '失败应被记住')

    // 第二次必须快速失败，而不是再等一轮注入超时。
    const startedAt = Date.now()
    await assert.rejects(
      dispatch(ActionName.CHAT_STATUS, { tabId: 80 }, 4_000, undefined, Date.now() + 4_000),
      (err) => err instanceof BridgeError && err.code === ErrorCode.TAB_NOT_READY,
    )
    assert.ok(Date.now() - startedAt < 1_000, `第二次应立即失败，实际用了 ${Date.now() - startedAt}ms`)

    // 页面重新加载完成后这条记忆必须作废——刷新就是它的恢复手段。
    onUpdated.emit(80, { status: 'complete' })
    assert.equal(injectionFailures.has(80), false)
  } finally {
    restore()
  }
})

test('cleanup 在同会话有存活 keeper 时关闭冻死的副本', async () => {
  const url = 'https://chatgpt.com/c/9999aaaa-bbbb'
  addTab({ id: 90, url, groupId: 13 })
  addTab({ id: 91, url, groupId: 13 })
  manageGroup(13, [90, 91])
  statusByTab.set(90, ChatState.IDLE)
  const restore = freezeTab([91])

  try {
    const result = await dispatch(ActionName.TABS_CLEANUP, {}, 20_000)
    assert.equal(tabs.has(90), true, '存活副本保留')
    assert.equal(tabs.has(91), false, '冻死副本应被关闭')
    assert.equal(result.closedDuplicate, 1)
    assert.equal(result.skippedBusy, 0, '冻死不等于忙碌')
  } finally {
    restore()
  }
})

test('cleanup 在没有存活 keeper 时保留冻死的副本', async () => {
  const url = 'https://chatgpt.com/c/cccc1234-5678'
  addTab({ id: 100, url, groupId: 14 })
  addTab({ id: 101, url, groupId: 14 })
  manageGroup(14, [100, 101])
  const restore = freezeTab([100, 101])

  try {
    const result = await dispatch(ActionName.TABS_CLEANUP, {}, 20_000)
    assert.equal(tabs.has(100), true)
    assert.equal(tabs.has(101), true, '两个都读不到时不能删——没有任何存活副本能代表这个会话')
    assert.equal(result.closedDuplicate, 0)
  } finally {
    restore()
  }
})

test('cleanup 保留 generating 会话并删除同会话的空闲副本', async () => {
  const url = 'https://chatgpt.com/c/12345678-abcd'
  addTab({ id: 20, url, groupId: 6 })
  addTab({ id: 21, url, groupId: 6 })
  manageGroup(6, [20, 21])
  statusByTab.set(20, ChatState.GENERATING)
  statusByTab.set(21, ChatState.IDLE)

  const result = await dispatch(ActionName.TABS_CLEANUP, {}, 15_000)
  assert.equal(result.closedDuplicate, 1)
  assert.equal(result.skippedBusy, 1)
  assert.equal(tabs.has(20), true)
  assert.equal(tabs.has(21), false)
})
