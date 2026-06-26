import { getPromptsTable } from "#/database/prompts"
import { EDITABLE_PROMPT_KEYS } from "#/prompts/douyin"
import type { PromptKey } from "#/prompts/douyin"

// 删除某份 prompt 的覆盖 → 下次读回退打包默认（恢复默认）。
export default defineEventHandler(async (event) => {
  const key = getQuery(event).key
  if (typeof key !== "string" || !EDITABLE_PROMPT_KEYS.includes(key as PromptKey)) {
    throw createError({ statusCode: 400, message: "该 prompt 不可编辑" })
  }
  const table = await getPromptsTable()
  if (!table) {
    throw createError({ statusCode: 500, message: "prompts 表不可用" })
  }
  await table.remove(key as PromptKey)
  return { ok: true }
})
