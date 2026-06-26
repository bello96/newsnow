import { getPromptsTable } from "#/database/prompts"
import { PROMPT_KEYS } from "#/prompts/douyin"
import type { PromptKey } from "#/prompts/douyin"

// 删除某份 prompt 的覆盖 → 下次读回退打包默认（恢复默认）。
export default defineEventHandler(async (event) => {
  const key = getQuery(event).key
  if (typeof key !== "string" || !PROMPT_KEYS.includes(key as PromptKey)) {
    throw createError({ statusCode: 400, message: "无效的 prompt key" })
  }
  const table = await getPromptsTable()
  if (!table) {
    throw createError({ statusCode: 500, message: "prompts 表不可用" })
  }
  await table.remove(key as PromptKey)
  return { ok: true }
})
