---
name: chatgpt-pro
description: 通过浏览器插件操作网页版 ChatGPT Pro 进行双代理协作。当用户说"和 ChatGPT Pro 探讨/讨论某个方案"、"让 ChatGPT Pro review/审查代码"、"让 ChatGPT Pro 完成/实现某个功能"、"问问 ChatGPT Pro"、"让 GPT 出个方案"、"ChatGPT Pro 怎么看"时使用。注意：这里的 ChatGPT Pro 指浏览器里登录的网页版，由 agent-bridge MCP 驱动；不是调用本地 codex / claude CLI 去跑子代理。
---

# ChatGPT Pro 双代理协作

用户的这一句话**不是**完整指令。完整协议（角色分工、上下文传递策略、会话纪律、人工边界、验收流程、报告格式）内置在 agent-bridge MCP server 里，与工具同版本维护。**不要凭本 skill 或记忆操作，先取协议。**

**"ChatGPT Pro" 指的是浏览器里已登录的网页版**（通过 agent-bridge 浏览器扩展操作）。绝不要把这句话理解成"调用本地 codex CLI / claude CLI 跑一个子代理"——那是完全不同的东西。

## 流程

1. **判定模式**：
   - 探讨方案、选型、架构、可行性 → `discuss`
   - 审查代码、找 bug、安全审查、第二意见 → `review`
   - 按既定计划/方案写代码、出补丁 → `implement`
2. **取协议**：调用 MCP 工具 `chatgpt_collab_guide`，`mode` 为上述模式，`task` 传用户的需求原文（保持完整，不要压缩）。
3. **严格按返回的协议执行**：确认桥接状态 → 准备上下文 → 新会话 → 发送 → 分段等待 → 独立验收 → 按协议末尾的报告格式汇报。

## 硬性规则（协议的关键约束摘要，细节以协议为准）

- 不催促、不重发、不打断生成；等待用 `chatgpt_wait_reply` 反复调用，"仍在生成"是正常返回。
- 遇到 `LOGIN_REQUIRED`（登录失效/验证码/两步验证）：立即停下通知用户，不得尝试绕过，不得索取凭据。
- 未经用户明确授权：不得 git commit / push / PR / 部署。
- ChatGPT Pro 的结论不直接采信——review 的每条发现、implement 的每个补丁，都必须本地独立验收。

## 协议不可用时的兜底

如果 `chatgpt_collab_guide` 调用失败（MCP 未注册等），直接告诉用户需要先注册 agent-bridge MCP，**不要**自己凭印象编一套流程往下走——协议和工具必须同源，否则工具行为（分段等待、错误语义）和你假设的流程会对不上。
