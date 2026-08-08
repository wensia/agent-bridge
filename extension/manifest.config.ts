import { defineManifest } from '@crxjs/vite-plugin'
import pkg from './package.json' with { type: 'json' }

const CHATGPT_ORIGINS = ['https://chatgpt.com/*', 'https://chat.openai.com/*']

export default defineManifest({
  manifest_version: 3,
  name: 'Agent Bridge',
  version: pkg.version,
  description: '让本地 agent 通过 MCP 遥控浏览器里已登录的 ChatGPT 会话',

  // storage: 保存 bridge 地址；tabs: 定位会话标签页；scripting: 通用页面的按需注入；
  // alarms: service worker 被回收后定时唤醒重连；tabGroups: 把 MCP 创建的标签页归组。
  permissions: ['storage', 'tabs', 'scripting', 'alarms', 'tabGroups'],

  // 默认只要 ChatGPT 域。全站权限是可选的，需要 page.* 通用动作时在 popup 里手动授予。
  host_permissions: CHATGPT_ORIGINS,
  optional_host_permissions: ['<all_urls>'],

  background: {
    service_worker: 'src/background/index.ts',
    type: 'module',
  },

  content_scripts: [
    {
      matches: CHATGPT_ORIGINS,
      js: ['src/content/chatgpt.ts'],
      run_at: 'document_idle',
    },
    {
      // 网络层观测必须跑在 MAIN world（isolated world 拿不到页面自己的 fetch），
      // 且必须早于页面发出第一个后端请求，所以是 document_start。
      matches: CHATGPT_ORIGINS,
      js: ['src/content/netwatch.ts'],
      run_at: 'document_start',
      world: 'MAIN',
    },
  ],

  action: {
    default_popup: 'src/popup/index.html',
    default_title: 'Agent Bridge',
  },

  icons: {
    16: 'icons/icon16.png',
    48: 'icons/icon48.png',
    128: 'icons/icon128.png',
  },
})
