/**
 * 把 ChatGPT 渲染出来的消息 DOM 还原成 Markdown。
 *
 * 不能直接用 innerText：那样代码块的围栏和语言会丢，"复制代码" 之类的按钮文案还会混进正文，
 * agent 拿去解析补丁就会出错。
 */

const SKIP_TAGS = new Set(['BUTTON', 'SVG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'CANVAS'])
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'UL', 'OL', 'LI', 'BLOCKQUOTE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'TR', 'HR', 'PRE',
])

export interface SerializedMessage {
  text: string
  codeBlocks: Array<{ lang: string; code: string }>
}

export function serializeMessage(root: Element): SerializedMessage {
  const out: string[] = []
  const codeBlocks: Array<{ lang: string; code: string }> = []
  walk(root, out, codeBlocks)
  const text = out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return { text, codeBlocks }
}

function walk(node: Node, out: string[], codeBlocks: SerializedMessage['codeBlocks']): void {
  if (node.nodeType === Node.TEXT_NODE) {
    // 浏览器渲染时会折叠源码里的换行和缩进，照搬进正文就会出错：
    // ChatGPT 的列表是 <li> 换行缩进 <p>内容</p> </li>，原样保留会让 "-" 和内容断成两行。
    // 代码块不走这里（PRE 单独处理），所以折叠不会破坏代码缩进。
    const collapsed = (node.textContent ?? '').replace(/\s+/g, ' ')
    if (collapsed.trim() === '') {
      // 纯空白只在两段行内文本之间保留一个空格，块级边界处直接丢弃。
      const prev = out[out.length - 1]
      if (collapsed !== '' && prev !== undefined && !/\s$/.test(prev)) out.push(' ')
      return
    }
    out.push(collapsed)
    return
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return

  const el = node as HTMLElement
  // SVG 元素的 tagName 保留原始大小写（'svg' 而非 'SVG'），统一大写后再比对。
  const tag = el.tagName.toUpperCase()

  if (SKIP_TAGS.has(tag)) return
  // 无障碍用的隐藏文本会重复正文内容，跳过。
  if (el.classList.contains('sr-only') || el.getAttribute('aria-hidden') === 'true') return

  if (tag === 'PRE') {
    const block = extractCodeBlock(el)
    codeBlocks.push(block)
    out.push(`\n\`\`\`${block.lang}\n${block.code}\n\`\`\`\n\n`)
    return
  }

  if (tag === 'CODE') {
    out.push(`\`${el.textContent ?? ''}\``)
    return
  }

  if (tag === 'BR') {
    out.push('\n')
    return
  }

  if (tag === 'A') {
    const href = el.getAttribute('href')
    const label = el.textContent ?? ''
    out.push(href ? `[${label}](${href})` : label)
    return
  }

  if (tag === 'STRONG' || tag === 'B') {
    out.push(`**${el.textContent ?? ''}**`)
    return
  }

  if (tag === 'EM' || tag === 'I') {
    out.push(`*${el.textContent ?? ''}*`)
    return
  }

  const prefix = blockPrefix(el)
  if (prefix) out.push(prefix)

  for (const child of Array.from(el.childNodes)) {
    walk(child, out, codeBlocks)
  }

  if (BLOCK_TAGS.has(tag)) out.push('\n')
  if (tag === 'P' || /^H[1-6]$/.test(tag) || tag === 'BLOCKQUOTE') out.push('\n')
}

function blockPrefix(el: HTMLElement): string {
  const tag = el.tagName.toUpperCase()
  if (/^H[1-6]$/.test(tag)) return `\n${'#'.repeat(Number(tag[1]))} `
  if (tag === 'LI') {
    const parent = el.parentElement?.tagName
    if (parent === 'OL') {
      const index = Array.from(el.parentElement?.children ?? []).indexOf(el) + 1
      return `${index}. `
    }
    return '- '
  }
  if (tag === 'BLOCKQUOTE') return '\n> '
  if (tag === 'HR') return '\n---\n'
  return ''
}

function extractCodeBlock(pre: HTMLElement): { lang: string; code: string } {
  const codeEl = pre.querySelector('code')
  const code = (codeEl ?? pre).textContent ?? ''

  let lang = ''
  const classLang = Array.from(codeEl?.classList ?? []).find((c) => c.startsWith('language-'))
  if (classLang) {
    lang = classLang.slice('language-'.length)
  } else {
    // ChatGPT 把语言名放在代码块顶栏的一个 div 里。不能直接取第一个 div ——
    // 那通常是包住整块的容器，textContent 会把代码本身也带上。
    // 只认叶子 div：既不含嵌套 div，也不含 code。
    const label = Array.from(pre.querySelectorAll('div')).find(
      (d) => !d.querySelector('div') && !d.querySelector('code') && (d.textContent ?? '').trim().length > 0,
    )
    const header = label?.textContent?.trim() ?? ''
    if (header && header.length <= 20 && !header.includes('\n')) lang = header
  }
  return { lang: lang === '复制代码' || lang === 'Copy code' ? '' : lang, code: code.replace(/\n+$/, '') }
}
