import { getPromptsTable } from "#/database/prompts"
import { EDITABLE_PROMPT_KEYS } from "#/prompts/douyin"
import type { PromptKey } from "#/prompts/douyin"

// 保存某份 prompt 的覆盖内容（拒绝空白，防把 prompt 清空导致 LLM 崩）。
export default defineEventHandler(async (event) => {
  const body = await readBody<{ key?: string; content?: string }>(event).catch(
    () => ({}) as { key?: string; content?: string },
  )
  if (!body.key || !EDITABLE_PROMPT_KEYS.includes(body.key as PromptKey)) {
    throw createError({ statusCode: 400, message: "该 prompt 不可编辑" })
  }
  if (typeof body.content !== "string" || !body.content.trim()) {
    throw createError({ statusCode: 400, message: "prompt 内容不能为空" })
  }
  const table = await getPromptsTable()
  if (!table) {
    throw createError({ statusCode: 500, message: "prompts 表不可用" })
  }
  await table.upsert(body.key as PromptKey, body.content)
  return { ok: true }
})
