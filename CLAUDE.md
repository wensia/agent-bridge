# Agent Bridge 工作约定

## 版本号

**每完成一个改动就升一次版本号**，哪怕只是很小的修复：

```bash
npm run bump          # 补丁位 +1，日常都用这个
npm run bump minor    # 次版本 +1
npm run bump 1.2.3    # 指定版本
npm run version:check # 只校验三处是否一致
```

三个 `package.json`（根、`extension/`、`mcp-server/`）必须保持同一个版本号；扩展 manifest 的 `version` 由 `extension/package.json` 派生。

为什么必须做：版本号是判断「浏览器里跑的到底是不是刚构建的那份」的唯一依据 —— popup 和 `chatgpt_status` 的 `extensionVersion` 都显示它。改了代码不升版本，重载后就无法确认改动是否真的生效，排查时会浪费大量时间在假象上。

顺序固定为：**改代码 → `npm run bump` → `npm run build` → 让用户在 `chrome://extensions` 重载扩展**。

## 验收门禁

改完代码依次跑：

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

`npm test` 包含扩展的 Chrome API mock 测试、MCP 工具单测和 MCP 冒烟测试。

## mock 测不到的东西

`extension/scripts/test-background.mjs` 用 jsdom + 手写 `chrome.*` mock，能验证分支逻辑，**验证不了真实浏览器行为**：service worker 回收时序、`storage.session` 生命周期、`onUpdated` 事件投递、标签页冻结。这一类只能在真实浏览器里验收 —— 曾有一个 `chrome.scripting.executeScript` 永不返回导致会话永久不可用的缺陷（F-09），mock 里 `executeScript` 总是 settle，原理上抓不到。

## 安全边界

- 未经用户当次明确授权，不 commit、push、创建 PR、部署。
- 遇到 `LOGIN_REQUIRED`、验证码、账号选择、2FA：立即停下通知用户，不绕过，不索取凭据。
- 收到 `OUTCOME_UNKNOWN` 不要盲目重试，先核对页面真实状态。
- Agent Bridge 分组**之外**的 ChatGPT 页面属于用户：除非调用方通过 conversation 精确指名，否则不读取、不点击、不复用、不刷新、不暴露详情。
- `~/.agent-bridge/pairing-secret` 等价于可驱动已登录浏览器的凭据，保持 `0600`。
