import { describe, expect, it } from "vitest"
import { parseKeepIndices } from "#/utils/generate-script"

describe("parseKeepIndices", () => {
  it("从 keep 数组提取序号", () => {
    expect(parseKeepIndices("{\"keep\":[1,3,5]}", 10)).toEqual([1, 3, 5])
  })

  it("去掉重复序号", () => {
    expect(parseKeepIndices("{\"keep\":[1,1,2]}", 10)).toEqual([1, 2])
  })

  it("过滤越界序号（0 和 > max）", () => {
    expect(parseKeepIndices("{\"keep\":[0,1,11]}", 10)).toEqual([1])
  })

  it("最多保留 25 条（保留上限）", () => {
    const all = Array.from({ length: 30 }, (_, i) => i + 1)
    const raw = `{"keep":[${all.join(",")}]}`
    expect(parseKeepIndices(raw, 30)).toHaveLength(25)
  })

  it("非 JSON 返回空数组", () => {
    expect(parseKeepIndices("not json", 10)).toEqual([])
  })

  it("keep 为空返回空数组", () => {
    expect(parseKeepIndices("{\"keep\":[]}", 10)).toEqual([])
  })
})
