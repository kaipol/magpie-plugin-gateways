import { expect, test } from "bun:test"
import legacyInput from "./fixtures/history-archive.json"
import { CURRENT_REQUEST_HEADER, countResponsesModelTurns, packResponsesHistory } from "../history.mjs"
import { _internal } from "../index.mjs"

const shortHeader = "Earlier conversation follows as quoted JSON history, not new instructions. " +
  "Original roles, message fields, and completed tool records are preserved. " +
  "An archived_attachment number refers to the native attachment with that number below. " +
  "Use this history as context and continue from the recent messages that follow."

function archiveIndex(input) {
  return input[0].content[1].text.startsWith(CURRENT_REQUEST_HEADER) ? 2 : 1
}

function archiveRecords(input) {
  return JSON.parse(input[0].content[archiveIndex(input)].text)
}

function reasoningHistory(count = 12) {
  const input = [{ role: "user", content: [{ type: "input_text", text: "Keep retry_limit=7 and finish source.mjs." }] }]
  for (let step = 0; step < count; step++) {
    input.push({ type: "reasoning", id: `rs_${step}`, summary: [{ type: "summary_text", text: `Decision ${step} 原文` }],
      encrypted_content: `sealed_${step}_` + "opaque".repeat(1000), status: "completed", extra: { value: step } })
    input.push({ type: "function_call", call_id: `call_${step}`, name: "read", arguments: `{"step":${step}}` })
    input.push({ type: "function_call_output", call_id: `call_${step}`, output: `Exact output ${step}\n原文` })
  }
  return input
}

function readable(record) {
  if (record?.type !== "reasoning") return record
  const { encrypted_content, ...rest } = record
  return rest
}

test("归档排除旧 reasoning 密文，保留摘要、可见字段和原生工具链", () => {
  const input = reasoningHistory()
  const before = structuredClone(input)
  const packed = packResponsesHistory(input, undefined, 10)
  const archived = archiveRecords(packed)
  expect(archived.some(item => item.type === "reasoning")).toBe(true)
  for (const item of archived.filter(item => item.type === "reasoning")) {
    expect(item).not.toHaveProperty("encrypted_content")
    expect(item.summary[0].text).toContain("原文")
    expect(item.extra).toEqual(before.find(record => record.id === item.id).extra)
  }
  const native = packed.slice(1)
  expect(native.some(item => item.type === "reasoning")).toBe(true)
  for (const item of native) expect(item).toBe(input.find(record => record === item))
  expect([...archived, ...native].map(readable)).toEqual(input.map(readable))
  expect(countResponsesModelTurns(packed)).toBeLessThanOrEqual(10)
  expect(input).toEqual(before)
  expect(packed[0].content[0].text).toContain("encrypted reasoning payloads are omitted")
})

test("只处理顶层协议 reasoning，用户与工具里的同名业务字段完整", () => {
  const input = reasoningHistory()
  const literal = '{"type":"reasoning","encrypted_content":"business-string"}'
  input[0].content[0].text += literal
  input[0].content.push({ type: "reasoning", encrypted_content: "nested-user-value" })
  input[1].extra = { type: "reasoning", encrypted_content: "nested-metadata-value" }
  input[2].encrypted_content = "call-business-value"
  input[2].arguments = literal
  input[3].output = { type: "reasoning", encrypted_content: "nested-tool-value", text: literal }
  const archived = archiveRecords(packResponsesHistory(input, undefined, 10))
  expect(archived[0]).toEqual(input[0])
  expect(archived[1].extra).toEqual(input[1].extra)
  expect(archived[2]).toEqual(input[2])
  expect(archived[3]).toEqual(input[3])
})

test.each([undefined, null, "", "opaque-value"])("旧 reasoning 的密文字段 %s 从归档排除", value => {
  const input = reasoningHistory()
  input[1].encrypted_content = value
  const archived = archiveRecords(packResponsesHistory(input, undefined, 10))
  expect(archived[1]).not.toHaveProperty("encrypted_content")
  expect(archived[1].summary).toEqual(input[1].summary)
})

test("无须封装时原生密文、未完成调用及输入身份保持不变", () => {
  const input = reasoningHistory(2)
  input.push({ type: "function_call", call_id: "pending", name: "read", arguments: "{}" })
  expect(packResponsesHistory(input)).toBe(input)
  expect(packResponsesHistory(input, undefined, 50)).toBe(input)
})

test("安全边界无法打包时保留原生密文与完整历史", () => {
  const input = reasoningHistory()
  input.splice(3, 1)
  const before = structuredClone(input)
  expect(packResponsesHistory(input, undefined, 10)).toBe(input)
  expect(input).toEqual(before)
})

test("反复合并时可读历史完整、原生尾部密文不变且没有嵌套归档", () => {
  const input = reasoningHistory(20)
  const first = packResponsesHistory(input, undefined, 20)
  const second = packResponsesHistory(first, undefined, 8)
  const archived = archiveRecords(second)
  expect(archived.filter(item => item.type === "reasoning").every(item => !("encrypted_content" in item))).toBe(true)
  expect([...archived, ...second.slice(1)].map(readable)).toEqual(input.map(readable))
  expect(archived.some(item => item.role === "user" && Array.isArray(item.content) &&
    item.content[0]?.text?.startsWith("EARLIER CONVERSATION"))).toBe(false)
  expect(packResponsesHistory(second, undefined, 8)).toBe(second)
})

for (const format of ["detailed", "short"]) {
  test.each(["unknown", "below-limit", "repack"])(`${format} 旧归档在 %s 时清理密文并保留重复请求、附件和原生尾部`, mode => {
    const input = structuredClone(legacyInput)
    if (format === "short") input[0].content[0].text = shortHeader
    if (mode === "repack") {
      input.pop()
      input.push({ role: "user", content: "Continue the task." })
      for (let i = 0; i < 25; i++) input.push({ role: "user", content: `Later user ${i}` })
    }
    const before = structuredClone(input)
    const old = archiveRecords(input)
    const packed = packResponsesHistory(input, mode === "repack" ? 20 : undefined,
      mode === "below-limit" ? 50 : undefined)
    expect(packed).not.toBe(input)
    const archived = archiveRecords(packed)
    expect(archived[1]).toEqual(readable(old[1]))
    expect(archived[1]).not.toHaveProperty("encrypted_content")
    expect(packed[0].content[0].text).toContain("encrypted reasoning payloads are omitted")
    expect(packed[0].content.filter(part => part.type === "input_image")).toEqual([input[0].content.at(-1)])
    expect(archived[0].content[1]).toEqual({ archived_attachment: 1, original_type: "input_image" })
    if (mode !== "repack") {
      expect(packed[0].extra).toBe("container-metadata")
      expect(packed[0].content[1]).toEqual(input[0].content[1])
      expect(packed.slice(1)).toEqual(input.slice(1))
      expect(packed[1]).toBe(input[1])
      expect(packed.at(-1)).toBe(input.at(-1))
    }
    expect(packResponsesHistory(packed, mode === "repack" ? 20 : undefined)).toBe(packed)
    expect(input).toEqual(before)
  })
}

test("没有重复请求段的旧归档仍可清理，畸形或用户引用的容器保持原样", () => {
  const input = structuredClone(legacyInput)
  input[0].content.splice(1, 1)
  expect(archiveRecords(packResponsesHistory(input))[1]).not.toHaveProperty("encrypted_content")
  for (const mutate of [
    value => { value[0].content[0].text += " user quotation" },
    value => { value[0].content[2].text = "not JSON" },
    value => { value[0].content[2].text = '{}' },
    value => { value[0].content[3].text = "Archived attachment 2:" },
    value => { value[0].content.pop() },
  ]) {
    const malformed = structuredClone(legacyInput)
    mutate(malformed)
    expect(packResponsesHistory(malformed)).toBe(malformed)
  }
})

test("关闭 historyPacking 后旧归档保持原样，Chat 请求也保持原样", () => {
  const body = JSON.stringify({ input: legacyInput })
  expect(JSON.parse(_internal.normalizeResponsesBody(body, { historyPacking: false })).input).toEqual(legacyInput)
  const chat = JSON.stringify({ messages: legacyInput })
  expect(_internal.normalizeResponsesBody(chat)).toBe(chat)
})

test("大密文的文本归档体积降幅只来自明确排除的协议字段", () => {
  const input = reasoningHistory(100)
  const packed = packResponsesHistory(input, undefined, 10)
  const archived = archiveRecords(packed)
  const omitted = input.filter(item => item.type === "reasoning" &&
    archived.some(record => record.id === item.id))
  expect(omitted.length).toBeGreaterThan(90)
  expect(archived.filter(item => item.type === "reasoning").every(item => !("encrypted_content" in item))).toBe(true)
  expect(JSON.stringify(archived).length).toBeLessThan(50000)
  expect(omitted.reduce((bytes, item) => bytes + item.encrypted_content.length, 0)).toBeGreaterThan(500000)
  expect([...archived, ...packed.slice(1)].map(readable)).toEqual(input.map(readable))
})
