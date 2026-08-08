import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

/**
 * 协作协议的唯一真值源是 prompts/*.md，和工具同仓库、同版本演进。
 * 通过两个通道暴露：
 * - MCP prompts：支持该能力的客户端会把它们列成可选的斜杠命令
 * - chatgpt_collab_guide 工具：所有客户端都能调，skill 走这条路
 */
const PROMPT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../prompts')

export const COLLAB_MODES = ['discuss', 'review', 'implement'] as const
export const CollabModeSchema = z.enum(COLLAB_MODES)
export type CollabMode = z.infer<typeof CollabModeSchema>

const MODE_META: Record<CollabMode, { title: string; description: string }> = {
  discuss: {
    title: '和 ChatGPT Pro 探讨方案',
    description: '深入研究、方案对比与选型建议。产出决策依据，不交付代码。',
  },
  review: {
    title: '让 ChatGPT Pro 审查代码',
    description: '第二双眼睛式审查，产出按严重级分级的发现列表；每条发现需本地复核后才采信。',
  },
  implement: {
    title: '让 ChatGPT Pro 按计划实现',
    description: '按既定计划编写代码并交付 unified diff 补丁；本地隔离验收后才算完成。',
  },
}

function loadPart(name: string): string {
  return readFileSync(resolve(PROMPT_DIR, `${name}.md`), 'utf8').trim()
}

/** 组合出一份完整的操作手册：共享协议 + 模式专章 + 本次任务。 */
export function composeGuide(mode: CollabMode, task: string): string {
  return [loadPart('protocol'), loadPart(mode), `# 本次任务\n\n${task}`].join('\n\n---\n\n')
}

export function registerPrompts(server: McpServer): void {
  for (const mode of COLLAB_MODES) {
    const meta = MODE_META[mode]
    server.registerPrompt(
      `chatgpt_${mode}`,
      {
        title: meta.title,
        description: `${meta.description} 返回完整的双代理协作协议，请严格按协议执行。`,
        argsSchema: {
          task: z.string().min(1).describe('用户的需求原文，尽量完整，不要压缩'),
        },
      },
      ({ task }) => ({
        messages: [
          {
            role: 'user' as const,
            content: { type: 'text' as const, text: composeGuide(mode, task) },
          },
        ],
      }),
    )
  }
}
