// serialize.ts 决定 agent 最终读到什么内容 —— 代码块围栏丢了或者按钮文案混进正文，
// 上层拿去解析补丁就会出错。这里用 jsdom 复刻 ChatGPT 的消息结构做回归验证。
// 跑法：node scripts/test-serialize.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body></body>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.Node = dom.window.Node
globalThis.getComputedStyle = dom.window.getComputedStyle

const { serializeMessage } = await import('../src/content/serialize.ts')

function build(html) {
  const el = document.createElement('div')
  el.innerHTML = html
  return el
}

test('代码块保留围栏和语言', () => {
  // ChatGPT 的代码块外面裹着语言标签栏和复制按钮，两者都不该进正文。
  const el = build(`
    <p>下面是补丁：</p>
    <pre>
      <div class="contain-inline-size">
        <div class="flex items-center">typescript</div>
        <div class="sticky"><button>复制代码</button></div>
        <div><code class="language-typescript">const a = 1
const b = 2</code></div>
      </div>
    </pre>
  `)
  const { text, codeBlocks } = serializeMessage(el)

  assert.equal(codeBlocks.length, 1)
  assert.equal(codeBlocks[0].lang, 'typescript')
  assert.equal(codeBlocks[0].code, 'const a = 1\nconst b = 2')
  assert.match(text, /```typescript\nconst a = 1\nconst b = 2\n```/)
  assert.doesNotMatch(text, /复制代码/, '按钮文案不应出现在正文里')
})

test('没有 language- 类名时从顶栏取语言', () => {
  const el = build(`
    <pre><div><div>bash</div><div><code>npm run build</code></div></div></pre>
  `)
  const { codeBlocks } = serializeMessage(el)
  assert.equal(codeBlocks[0].lang, 'bash')
  assert.equal(codeBlocks[0].code, 'npm run build')
})

test('把复制按钮误当语言时留空而不是写错', () => {
  const el = build(`<pre><div><div>复制代码</div><code>ls</code></div></pre>`)
  const { codeBlocks } = serializeMessage(el)
  assert.equal(codeBlocks[0].lang, '')
})

test('列表、标题、链接、强调转成 Markdown', () => {
  const el = build(`
    <h2>验收标准</h2>
    <ul><li>跑通 <strong>lint</strong></li><li>补充测试</li></ul>
    <ol><li>第一步</li><li>第二步</li></ol>
    <p>参考 <a href="https://example.com/doc">文档</a></p>
  `)
  const { text } = serializeMessage(el)

  assert.match(text, /## 验收标准/)
  assert.match(text, /- 跑通 \*\*lint\*\*/)
  assert.match(text, /- 补充测试/)
  assert.match(text, /1\. 第一步/)
  assert.match(text, /2\. 第二步/)
  assert.match(text, /\[文档\]\(https:\/\/example\.com\/doc\)/)
})

test('列表项标记和内容留在同一行', () => {
  // ChatGPT 实际渲染出来的列表：li 里再包一层 p，且带源码缩进。
  // 这些缩进在浏览器里是折叠掉的，照搬进正文就会让 "-" 和内容断成两行。
  const el = build(`
    <ul>
      <li>
        <p>第一次怀孕；</p>
      </li>
      <li>
        <p>没有流产史；</p>
      </li>
    </ul>
  `)
  const { text } = serializeMessage(el)

  assert.match(text, /- 第一次怀孕；/)
  assert.match(text, /- 没有流产史；/)
  assert.doesNotMatch(text, /-\n/, '列表标记后面不应该换行')
})

test('折叠源码缩进但不粘连相邻行内元素', () => {
  const el = build(`<p>
    执行 <strong>build</strong> <em>then</em> test
  </p>`)
  const { text } = serializeMessage(el)
  assert.match(text, /执行 \*\*build\*\* \*then\* test/)
})

test('行内代码用反引号包住', () => {
  const el = build(`<p>执行 <code>npm test</code> 即可</p>`)
  const { text } = serializeMessage(el)
  assert.match(text, /`npm test`/)
})

test('跳过按钮、SVG 和无障碍隐藏文本', () => {
  const el = build(`
    <p>正文内容</p>
    <button>重新生成</button>
    <svg><title>图标</title></svg>
    <span class="sr-only">屏幕阅读器专用</span>
    <div aria-hidden="true">装饰性文字</div>
  `)
  const { text } = serializeMessage(el)

  assert.match(text, /正文内容/)
  assert.doesNotMatch(text, /重新生成/)
  assert.doesNotMatch(text, /图标/)
  assert.doesNotMatch(text, /屏幕阅读器专用/)
  assert.doesNotMatch(text, /装饰性文字/)
})

test('多个代码块按顺序收集', () => {
  const el = build(`
    <pre><code class="language-sh">git status</code></pre>
    <p>然后</p>
    <pre><code class="language-diff">- old
+ new</code></pre>
  `)
  const { codeBlocks, text } = serializeMessage(el)

  assert.equal(codeBlocks.length, 2)
  assert.deepEqual(codeBlocks.map((b) => b.lang), ['sh', 'diff'])
  assert.ok(text.indexOf('git status') < text.indexOf('+ new'), '顺序应与原文一致')
})

test('不产生连续三个以上换行', () => {
  const el = build(`<div><div><p>一</p></div></div><div><div><p>二</p></div></div>`)
  const { text } = serializeMessage(el)
  assert.doesNotMatch(text, /\n{3,}/)
})
