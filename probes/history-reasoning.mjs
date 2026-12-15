// 显式真实接口验证：XINGCHI_API_KEY=... bun probes/history-reasoning.mjs
// 最多 4 次请求，每次 60 秒、512 输出 token；仅生成合成历史，不读取本机会话。
import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { pathToFileURL } from "node:url"
import legacyInput from "../tests/fixtures/history-archive.json" with { type: "json" }
import { CURRENT_REQUEST_HEADER, packResponsesHistory } from "../history.mjs"

const key = process.env.XINGCHI_API_KEY
if (!key) throw new Error("Set XINGCHI_API_KEY to explicitly enable the live probe")
const entry = process.env.XINGCHI_PLUGIN_ENTRY
const { XingchiPlugin } = await import(entry ? pathToFileURL(entry).href : "../index.mjs")
const model = process.env.XINGCHI_MODEL || "gpt-6.1-sol"
const plugin = await XingchiPlugin({ client: {} }, { historyPacking: false, upstreamRecovery: false })
const loader = await plugin.auth.loader(async () => ({ type: "api", key }))
const tool = { type: "function", name: "calc", description: "Add two numbers", strict: true,
  parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"], additionalProperties: false } }
let calls = 0
async function request(label, input, stream = false, forceTool = false) {
  assert.ok(++calls <= 4, "live request budget")
  const response = await loader.fetch(`${loader.baseURL}/responses`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(60000),
    body: JSON.stringify({ model, input, store: false, stream, max_output_tokens: 512,
      instructions: "You are a coding assistant. Follow the user's task and return concise results.",
      reasoning: { effort: "low" }, include: ["reasoning.encrypted_content"], tools: [tool],
      tool_choice: forceTool ? { type: "function", name: "calc" } : "none" }),
  })
  const text = await response.text()
  let result
  if (stream) {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue
      const event = JSON.parse(line.slice(6))
      if (event.type === "response.completed" || event.type === "response.failed") result = event.response
    }
  } else {
    try { result = JSON.parse(text) } catch {}
  }
  console.log(JSON.stringify({ label, http: response.status, status: result?.status,
    error_code: result?.error?.code, error_type: result?.error?.type, usage: result?.usage }))
  assert.equal(response.status, 200, `${label}: HTTP status`)
  assert.equal(result?.status, "completed", `${label}: completion`)
  return result
}

const seed = await request("seed-tool", [{ role: "user", content: "Call calc to add 2 and 2." }], false, true)
const call = seed.output.find(item => item.type === "function_call")
const reasoning = seed.output.find(item => item.type === "reasoning" && item.encrypted_content)
assert.ok(call && reasoning, "seed must provide a real native reasoning and tool call")
const project = `archive-${randomUUID().slice(0, 8)}`
const input = [{ role: "user", content: `project=${project}; retry_limit=3; remaining_task=update README` },
  { role: "user", content: "Correction: retry_limit=7. Keep this value." }]
for (let step = 0; step < 8; step++) {
  input.push({ ...reasoning, id: `rs_archived_${step}` },
    { type: "function_call", call_id: `old_${step}`, name: "calc", arguments: '{"a":2,"b":2}' },
    { type: "function_call_output", call_id: `old_${step}`, output: "4" })
}
input.push({ role: "user", content: "Call calc to add 2 and 2." }, ...seed.output,
  { type: "function_call_output", call_id: call.call_id, output: "4" },
  { role: "user", content: "Return only JSON with project, corrected retry_limit, remaining_task, and result from the latest completed calc. Read earlier history. Do not repeat completed tools." })
const fixed = packResponsesHistory(input, undefined, 7)
const index = fixed[0].content[1].text.startsWith(CURRENT_REQUEST_HEADER) ? 2 : 1
const records = JSON.parse(fixed[0].content[index].text)
assert.ok(records.some(item => item.type === "reasoning"), "probe must archive reasoning")
assert.ok(fixed.slice(1).some(item => item.type === "reasoning" && item.encrypted_content), "native tail preserved")
const before = structuredClone(fixed)
before[0].content[0].text = legacyInput[0].content[0].text
before[0].content[index].text = JSON.stringify(records.map(item => item.type === "reasoning"
  ? { ...item, encrypted_content: reasoning.encrypted_content } : item))
function verify(result) {
  const text = result.output.flatMap(item => item.content || []).filter(item => item.type === "output_text")
    .map(item => item.text).join("")
  const json = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim())
  assert.equal(json.project, project)
  assert.equal(json.retry_limit, 7)
  assert.equal(json.remaining_task, "update README")
  assert.equal(Number(json.result), 4)
  assert.ok(!result.output.some(item => item.type === "function_call"), "completed tools must not repeat")
}
const oldResult = await request("before-json", before)
verify(oldResult)
const newResult = await request("after-json", fixed)
verify(newResult)
const streamed = await request("after-sse", fixed, true)
verify(streamed)
assert.ok(newResult.usage.input_tokens < oldResult.usage.input_tokens, "archive input tokens must decrease")
console.log(JSON.stringify({ outcome: "passed", calls, model, checks: ["history-recall", "corrected-value",
  "pending-task", "native-reasoning", "tool-continuation", "sse", "input-token-reduction"],
  archived_reasoning: records.filter(item => item.type === "reasoning").length,
  before_bytes: Buffer.byteLength(JSON.stringify(before)), after_bytes: Buffer.byteLength(JSON.stringify(fixed)),
  before_input_tokens: oldResult.usage.input_tokens, after_input_tokens: newResult.usage.input_tokens }))
