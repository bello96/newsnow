import { beforeEach, describe, expect, it } from "vitest"
import { createDatabase } from "db0"
import sqlite from "db0/connectors/better-sqlite3"
import { EDITABLE_PROMPT_KEYS, resolvePromptContent } from "#/prompts/douyin"
import { Prompts } from "#/database/prompts"

describe("resolvePromptContent", () => {
  it("有非空覆盖时返回覆盖（即使 asset 也存在）", () => {
    expect(resolvePromptContent("override", "asset", "douyin.md")).toBe("override")
  })

  it("覆盖为空白时回退 asset", () => {
    expect(resolvePromptContent("   ", "asset", "douyin.md")).toBe("asset")
  })

  it("覆盖为 null 时回退 asset", () => {
    expect(resolvePromptContent(null, "asset", "douyin.md")).toBe("asset")
  })

  it("覆盖与 asset 都缺失时抛错", () => {
    expect(() => resolvePromptContent(null, null, "douyin.md")).toThrow("缺少 prompt 资源 douyin.md")
  })
})

describe("prompts table", () => {
  let prompts: Prompts

  beforeEach(async () => {
    const db = createDatabase(sqlite({ name: ":memory:" }))
    prompts = new Prompts(db)
    await prompts.init()
  })

  it("get 未设置时返回 null", async () => {
    expect(await prompts.get("write")).toBeNull()
  })

  it("upsert 后 get 取回内容", async () => {
    await prompts.upsert("write", "我的写稿规范")
    expect(await prompts.get("write")).toBe("我的写稿规范")
  })

  it("upsert 同 key 覆盖旧内容", async () => {
    await prompts.upsert("write", "v1")
    await prompts.upsert("write", "v2")
    expect(await prompts.get("write")).toBe("v2")
  })

  it("getAll 返回所有已设置的覆盖", async () => {
    await prompts.upsert("write", "w")
    await prompts.upsert("select", "s")
    expect(await prompts.getAll()).toEqual({ write: "w", select: "s" })
  })

  it("remove 后 get 返回 null", async () => {
    await prompts.upsert("write", "w")
    await prompts.remove("write")
    expect(await prompts.get("write")).toBeNull()
  })
})

describe("editable prompt keys", () => {
  it("shortlist / select / write 都可编辑", () => {
    expect(EDITABLE_PROMPT_KEYS).toEqual(["shortlist", "select", "write"])
  })
})
