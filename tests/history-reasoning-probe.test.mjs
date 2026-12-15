import { expect, test } from "bun:test"

test("真实接口探针遵守四次调用预算并验证修复前后与 SSE 契约", async () => {
  const originalFetch = globalThis.fetch
  const originalLog = console.log
  const key = process.env.XINGCHI_API_KEY
  const entry = process.env.XINGCHI_PLUGIN_ENTRY
  const reports = []
  const requests = []
  process.env.XINGCHI_API_KEY = "sk-probe-fixture"
  delete process.env.XINGCHI_PLUGIN_ENTRY
  console.log = line => reports.push(JSON.parse(line))
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push(body)
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(body.max_output_tokens).toBe(512)
    expect(body.store).toBe(false)
    const usage = { input_tokens: JSON.stringify(body.input).length, output_tokens: 10 }
    if (requests.length === 1) {
      return Response.json({ status: "completed", usage, output: [
        { type: "reasoning", id: "rs_seed", summary: [], encrypted_content: "opaque".repeat(100) },
        { type: "function_call", id: "fc_seed", call_id: "call_seed", name: "calc", arguments: '{"a":2,"b":2}' },
      ] })
    }
    expect(body.input.slice(1).some(item => item.id === "rs_seed" && item.encrypted_content)).toBe(true)
    expect(body.input.slice(1).some(item => item.type === "function_call_output" && item.call_id === "call_seed")).toBe(true)
    const parts = body.input[0].content
    const archived = JSON.parse(parts.find(part => part.text?.startsWith("[")).text)
    const reasoning = archived.filter(item => item.type === "reasoning")
    // 保留量随对齐粒度变化：归档边界前移后进入归档的推理条目数。
    expect(reasoning).toHaveLength(6)
    expect(reasoning.every(item => Object.hasOwn(item, "encrypted_content"))).toBe(requests.length === 2)
    const project = archived[0].content.match(/project=([^;]+)/)[1]
    const result = { status: "completed", usage, output: [{ type: "message", role: "assistant", content: [
      { type: "output_text", text: JSON.stringify({ project, retry_limit: 7, remaining_task: "update README", result: 4 }) },
    ] }] }
    return body.stream ? new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: result })}\n\n`,
      { headers: { "content-type": "text/event-stream" } }) : Response.json(result)
  }
  try {
    await import("../probes/history-reasoning.mjs")
    expect(requests).toHaveLength(4)
    expect(reports.at(-1).outcome).toBe("passed")
    expect(reports.at(-1).before_input_tokens).toBeGreaterThan(reports.at(-1).after_input_tokens)
    expect(JSON.stringify(reports)).not.toContain("sk-probe-fixture")
    expect(JSON.stringify(reports)).not.toContain("opaque")
  } finally {
    globalThis.fetch = originalFetch
    console.log = originalLog
    if (key === undefined) delete process.env.XINGCHI_API_KEY
    else process.env.XINGCHI_API_KEY = key
    if (entry === undefined) delete process.env.XINGCHI_PLUGIN_ENTRY
    else process.env.XINGCHI_PLUGIN_ENTRY = entry
  }
})
