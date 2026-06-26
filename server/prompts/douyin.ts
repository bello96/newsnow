import { getPromptsTable } from "#/database/prompts"

export const PROMPT_FILES = {
  shortlist: "douyin-shortlist.md",
  select: "douyin-select.md",
  write: "douyin.md",
} as const

export type PromptKey = keyof typeof PROMPT_FILES

export const PROMPT_KEYS = Object.keys(PROMPT_FILES) as PromptKey[]

// 用户可在 /analyze 编辑的 prompt（shortlist 现承载质量筛选口味，开放编辑；改坏 JSON 有降级兜底）
export const EDITABLE_PROMPT_KEYS: PromptKey[] = ["shortlist", "select", "write"]

// 决定生效内容：DB 覆盖（非空）优先，否则用打包 asset，二者皆空则抛错。纯函数，便于单测。
export function resolvePromptContent(
  override: string | null | undefined,
  assetContent: string | null | undefined,
  fileName: string,
): string {
  if (override && override.trim()) {
    return override
  }
  if (assetContent) {
    return assetContent
  }
  throw new Error(`缺少 prompt 资源 ${fileName}，请确认 server/assets/prompts/${fileName} 已部署`)
}

// 读取某份 prompt 的当前生效内容：DB 覆盖优先 → 回退打包 asset
export async function loadPrompt(key: PromptKey): Promise<string> {
  const table = await getPromptsTable()
  const override = await table?.get(key)
  const asset = await useStorage("assets:server").getItem<string>(`prompts/${PROMPT_FILES[key]}`)
  return resolvePromptContent(override, asset, PROMPT_FILES[key])
}

// 写稿 prompt：基于已选定的主线 + 呼应新闻及正文，产出口播稿
export function getDouyinWritePrompt(): Promise<string> {
  return loadPrompt("write")
}

// 选题 prompt：从今日标题列表选出主线 + 呼应新闻，输出 JSON
export function getDouyinSelectPrompt(): Promise<string> {
  return loadPrompt("select")
}

// 初筛 prompt：把今日全部标题去重 + 过滤，保留最多 50 条候选，输出 JSON 序号
export function getDouyinShortlistPrompt(): Promise<string> {
  return loadPrompt("shortlist")
}
