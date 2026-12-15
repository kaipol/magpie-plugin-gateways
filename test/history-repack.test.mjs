// 打包会改写 input 开头，前缀缓存随之失效。所以只有真碰到上限那一轮才打包，
// 不能提前留出余量就每轮重打包（issue #11 / #16）。
import { expect, test } from "bun:test"
import { countResponsesModelTurns, packResponsesHistory } from "../history.mjs"

function turns(count) {
  const input = []
  for (let i = 1; i <= count; i++) {
    input.push({ role: "user", content: `question ${i}` })
    input.push({ role: "assistant", content: `answer ${i}` })
  }
  return input
}

test("到达上限才打包，打包后留出的余量不会立刻触发下一次打包", () => {
  const limit = 20
  const beforeLimit = turns(limit - 4)
  expect(packResponsesHistory(beforeLimit, undefined, limit)).toBe(beforeLimit)

  const atLimit = turns(limit)
  const packed = packResponsesHistory(atLimit, undefined, limit)
  expect(packed).not.toBe(atLimit)
  expect(countResponsesModelTurns(packed)).toBe(limit - 5)

  // 打包后原生部分只有 limit-5 条，再多一条仍远未到上限：这一轮不该重打包。
  const nextTurn = turns(limit - 4)
  expect(packResponsesHistory(nextTurn, undefined, limit)).toBe(nextTurn)
})

test("上一轮已打包的请求，这一轮仍未到上限时原文不动", () => {
  const limit = 20
  const packed = packResponsesHistory(turns(limit), undefined, limit)
  expect(packResponsesHistory(packed, undefined, limit)).toBe(packed)
})

test("连续几轮的归档字节一致，重复的当前请求排在最后", () => {
  const limit = 100
  const archiveOf = count => packResponsesHistory(turns(count), undefined, limit)[0].content

  const first = archiveOf(105)
  // 归档紧跟固定说明，是第二段。
  expect(first[1].text.startsWith("[")).toBe(true)

  // 边界按 5 条对齐：105、106 落在同一个边界上，归档字节完全相同。
  for (const count of [106, 109]) {
    const next = archiveOf(count)
    expect(next[1].text).toBe(first[1].text)
  }

  // 跨过对齐位置才整体前移一次：105 起归档 15 条，到 115 跨入下一个 15 条边界。
  expect(archiveOf(114)[1].text).toBe(first[1].text)
  expect(archiveOf(115)[1].text).not.toBe(first[1].text)
})

test("重复的当前请求排在归档之后，不会把前缀提前打断", () => {
  // 一条用户指令后连续执行工具步骤：切点会越过这条指令，需要重复它。
  const request = { role: "user", content: [{ type: "input_text", text: "修复入口相位错误并部署 原文" }] }
  const input = [request]
  for (let step = 1; step <= 105; step++) {
    input.push({ type: "function_call", call_id: `call_${step}`, name: "read", arguments: "{}" })
    input.push({ type: "function_call_output", call_id: `call_${step}`, output: `Result ${step}` })
  }
  const parts = packResponsesHistory(input, undefined, 100)[0].content
  expect(parts[1].text.startsWith("[")).toBe(true)
  expect(parts.at(-1).text.startsWith("CURRENT REQUEST")).toBe(true)
  // 归档本身不随轮次变化：下一轮多一个工具步骤，归档字节仍然相同。
  const next = [request, ...input.slice(1)]
  next.push({ type: "function_call", call_id: "call_extra", name: "read", arguments: "{}" })
  next.push({ type: "function_call_output", call_id: "call_extra", output: "Result extra" })
  expect(packResponsesHistory(next, undefined, 100)[0].content[1].text).toBe(parts[1].text)
})
