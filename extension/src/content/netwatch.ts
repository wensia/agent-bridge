/**
 * 网络层故障观测（MAIN world）。
 *
 * 为什么需要它：此前判定页面状态**只看 DOM**。ChatGPT 后端出错时页面会弹一条红色横幅，
 * 但停止按钮可能仍然挂在 DOM 里，于是扩展一直报 generating，等待方能空等到超时——
 * 实测遇到过「40 分钟 generating、0 个 assistant turn、页面顶部一条后端错误横幅」。
 * DOM 是渲染结果，不是事实来源；真正的事实是那些 fetch/XHR 的状态码。
 *
 * 为什么必须在 MAIN world：content script 跑在 isolated world，拿不到页面自己的
 * `window.fetch`。只有 MAIN world 才能包住页面真正发出的请求。
 *
 * 只观测、不干预：包装函数原样透传参数与返回值，任何异常都不吞、不改写。
 */

/** ChatGPT 的后端前缀。只观测这些，避免把第三方埋点的失败也算进来。 */
const BACKEND_PREFIXES = ['/backend-api/', '/backend-anon/', '/api/']

/**
 * 承载本轮回复的流式接口。它失败 = 这一轮确定完了，等待方必须立刻停止空等。
 * 其余后端接口（订阅信息、功能开关等）失败只是旁路问题，不能据此判定生成已死——
 * 「无法加载订阅」那条横幅就属于这一类，看着吓人但和生成流无关。
 */
const STREAM_PATTERNS = [/\/backend-api\/(f\/)?conversation(\/|$|\?)/]

interface NetFailure {
  path: string
  status: number
  statusText: string
  at: number
  fatal: boolean
}

function classify(rawUrl: string): { watched: boolean; path: string; fatal: boolean } {
  let path: string
  try {
    path = new URL(rawUrl, location.href).pathname
  } catch {
    return { watched: false, path: '', fatal: false }
  }
  const watched = BACKEND_PREFIXES.some((prefix) => path.startsWith(prefix))
  return { watched, path, fatal: STREAM_PATTERNS.some((re) => re.test(path)) }
}

function report(failure: NetFailure): void {
  // 只传路径，不传 query、不传响应体——里面可能有会话 id 之外的东西。
  window.postMessage({ __agentBridgeNetwatch: true, failure }, location.origin)
}

function note(rawUrl: string, status: number, statusText: string): void {
  const { watched, path, fatal } = classify(rawUrl)
  if (!watched) return
  report({ path, status, statusText, at: Date.now(), fatal })
}

const nativeFetch = window.fetch
window.fetch = function patchedFetch(this: unknown, ...args: Parameters<typeof fetch>) {
  const [input, init] = args
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  return nativeFetch.apply(this as never, [input, init] as never).then(
    (response: Response) => {
      if (!response.ok) note(url, response.status, response.statusText)
      return response
    },
    (err: unknown) => {
      // 网络层直接失败（断网、被拦截、CORS）：没有状态码，用 0 表示。
      note(url, 0, err instanceof Error ? err.message : String(err))
      throw err
    },
  )
} as typeof fetch

const NativeXHR = window.XMLHttpRequest
class WatchedXHR extends NativeXHR {
  private __abUrl = ''

  override open(method: string, url: string | URL, ...rest: unknown[]): void {
    this.__abUrl = typeof url === 'string' ? url : url.href
    this.addEventListener('load', () => {
      if (this.status >= 400) note(this.__abUrl, this.status, this.statusText)
    })
    this.addEventListener('error', () => note(this.__abUrl, 0, 'network error'))
    // @ts-expect-error 透传原生重载签名
    super.open(method, url, ...rest)
  }
}
window.XMLHttpRequest = WatchedXHR as unknown as typeof XMLHttpRequest

export {}
