import { expect, test } from "bun:test"
import legacyInput from "./fixtures/history-archive.json"
import { XingchiPlugin } from "../index.mjs"
import { CURRENT_REQUEST_HEADER } from "../history.mjs"

const base = "https://api.xingchiapi.com/v1"
const sse = (type, response) => `event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`
const success = sse("response.completed", { id: "accepted", status: "completed", output: [] })
const limit = { code: "session_turn_limit_exceeded", message: "This conversation has reached 20 turns." }

function archived(input) {
  const index = input[0].content[1].text.startsWith(CURRENT_REQUEST_HEADER) ? 2 : 1
  return JSON.parse(input[0].content[index].text)
}

async function withTransport(transport, check) {
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => transport(JSON.parse(typeof init.body === "string"
    ? init.body : new TextDecoder().decode(init.body)), init)
  try { await check() } finally { globalThis.fetch = original }
}

async function client(options) {
  const plugin = await XingchiPlugin({ client: {} }, options)
  return plugin.auth.loader(async () => ({ type: "api", key: "sk-reasoning-fixture" }))
}

function send(loader, input, { stream = false, binary = false } = {}) {
  const body = JSON.stringify({ input, model: "gpt-6.1-sol", stream })
  return loader.fetch(`${base}/responses`, { method: "POST", headers: { "content-type": "application/json" },
    body: binary ? new TextEncoder().encode(body) : body })
}

for (const stream of [false, true]) {
  test.each([false, true])(`loader ${stream ? "SSE" : "JSON"} 限轮重试与缓存预封装排除归档密文，binary=%s`, async binary => {
    const input = [{ role: "user", content: "project=reasoning-regression; retry_limit=7" },
      { type: "reasoning", id: "rs_old", summary: [{ type: "summary_text", text: "Keep retry_limit=7" }], encrypted_content: "old-opaque" },
      { type: "function_call", call_id: "old", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "old", output: "exact old result" }]
    for (let turn = 1; turn < 21; turn++) input.push({ role: "user", content: `Question ${turn}` })
    input.push({ type: "reasoning", id: "rs_recent", summary: [], encrypted_content: "native-opaque" },
      { type: "function_call", call_id: "pending", name: "read", arguments: "{}" })
    const before = structuredClone(input)
    const sent = []
    await withTransport((body, init) => {
      sent.push(body)
      expect(init.body instanceof Uint8Array).toBe(binary)
      const rejected = body.input.filter(item => item.role === "user").length > 20
      if (!stream) return rejected ? Response.json({ error: limit }, { status: 400 })
        : Response.json({ id: "accepted", status: "completed", output: [] })
      return new Response(rejected ? sse("response.failed", { status: "failed", error: limit }) : success,
        { headers: { "content-type": "text/event-stream" } })
    }, async () => {
      const loader = await client()
      const first = await send(loader, input, { stream, binary })
      expect(first.status).toBe(200)
      if (stream) expect(await first.text()).toBe(success)
      else expect((await first.json()).status).toBe("completed")
      expect(sent).toHaveLength(2)
      expect(sent[0].input[1].encrypted_content).toBe("old-opaque")
      for (const item of archived(sent[1].input).filter(item => item.type === "reasoning")) {
        expect(item).not.toHaveProperty("encrypted_content")
        expect(item.summary[0].text).toBe("Keep retry_limit=7")
      }
      expect(sent[1].input.slice(-2)).toEqual(input.slice(-2))
      expect(sent[1].input[0].content.map(part => part.text ?? "").join("\n")).not.toContain("old-opaque")
      const cached = await send(loader, input, { stream, binary })
      await cached.text()
      expect(sent).toHaveLength(3)
      expect(sent[2].input).toEqual(sent[1].input)
      expect(input).toEqual(before)
    })
  })
}

test.each([true, false])("loader 在没有轮次预算时遵守旧归档清理开关 historyPacking=%s", async historyPacking => {
  const before = structuredClone(legacyInput)
  let sent
  await withTransport(body => {
    sent = body
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const result = await send(await client({ historyPacking }), legacyInput)
    expect(result.status).toBe(200)
    await result.text()
    if (historyPacking) {
      expect(archived(sent.input)[1]).not.toHaveProperty("encrypted_content")
      expect(sent.input.slice(1)).toEqual(legacyInput.slice(1))
      expect(sent.input[0].content.at(-1)).toEqual(legacyInput[0].content.at(-1))
    } else expect(sent.input).toEqual(legacyInput)
    expect(legacyInput).toEqual(before)
  })
})
