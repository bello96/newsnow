import process from "node:process"
import type { Database } from "db0"
import type { PromptKey } from "#/prompts/douyin"

export class Prompts {
  constructor(private db: Database) {}

  async init() {
    await this.db
      .prepare(
        `
      CREATE TABLE IF NOT EXISTS prompts (
        key TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `,
      )
      .run()
    logger.success("init prompts table")
  }

  async get(key: PromptKey): Promise<string | null> {
    const res = (await this.db.prepare(`SELECT content FROM prompts WHERE key = ?`).get(key)) as any
    return res?.content ?? null
  }

  async getAll(): Promise<Partial<Record<PromptKey, string>>> {
    const res = (await this.db.prepare(`SELECT key, content FROM prompts`).all()) as any
    const rows = (res.results ?? res) as any[]
    const out: Partial<Record<PromptKey, string>> = {}
    for (const r of rows) {
      out[r.key as PromptKey] = r.content as string
    }
    return out
  }

  async upsert(key: PromptKey, content: string): Promise<void> {
    await this.db
      .prepare(
        `
      INSERT INTO prompts (key, content, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        content = excluded.content,
        updated_at = excluded.updated_at
    `,
      )
      .run(key, content, Date.now())
  }

  async remove(key: PromptKey): Promise<void> {
    await this.db.prepare(`DELETE FROM prompts WHERE key = ?`).run(key)
  }
}

export async function getPromptsTable() {
  try {
    const db = useDatabase()
    if (process.env.ENABLE_CACHE === "false") {
      return
    }
    const prompts = new Prompts(db)
    if (process.env.INIT_TABLE !== "false") {
      await prompts.init()
    }
    return prompts
  } catch (e) {
    logger.error("failed to init prompts ", e)
  }
}
