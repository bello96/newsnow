import { getPromptsTable } from "#/database/prompts"
import { EDITABLE_PROMPT_KEYS, loadPrompt } from "#/prompts/douyin"
import type { PromptKey } from "#/prompts/douyin"

// 返回可编辑 prompt（select / write）的当前生效内容 + 是否自定义，供前端查看/编辑。
export default defineEventHandler(async () => {
  try {
    const table = await getPromptsTable()
    const overrides: Partial<Record<PromptKey, string>> = table ? await table.getAll() : {}
    const entries = await Promise.all(
      EDITABLE_PROMPT_KEYS.map(async (key) => {
        const content = await loadPrompt(key)
        const isCustom = Boolean(overrides[key]?.trim())
        return [key, { content, isCustom }] as const
      }),
    )
    return Object.fromEntries(entries) as Record<PromptKey, { content: string; isCustom: boolean }>
  } catch (e: any) {
    throw createError({ statusCode: 500, message: e?.message || "读取约束文档失败" })
  }
})
