import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"

const parseBody = init => JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { PirtenPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"
import { parseTurnFeedback } from "../turn-limits.mjs"
import { readHandoffPolicy, readHandoffTranscript, runHandoff } from "../scripts/codex-handoff.mjs"

const base = "https://free.pirten.com/v1"
const model = "gpt-6.3-astra"
const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/

function toolConversation(count) {
  const input = [
    { role: "user", content: "旧任务首条消息：保留 retry_limit=7" },
    { role: "assistant", content: "好的" },
  ]
  for (let step = 1; step <= count; step++) {
    input.push({
      type: "function_call",
      id: `fc_${step}`,
      call_id: `call_${step}`,
      name: "record_step",
      arguments: JSON.stringify({ step }),
    })
    input.push({ type: "function_call_output", call_id: `call_${step}`, output: `完成 ${step}` })
  }
  input.push({ role: "user", content: "继续当前任务" })
  return input
}

async function withDirectory(check) {
  const directory = await mkdtemp(join(tmpdir(), "pirten-batch-"))
  try {
    await check(directory)
  } finally {
    const target = await realpath(directory)
    const within = relative(await realpath(tmpdir()), target)
    if (isAbsolute(within) || within.startsWith("..") || !within.startsWith("pirten-batch-")) {
      throw new Error("Fixture cleanup escaped its temporary directory")
    }
    await rm(target, { recursive: true, force: true })
  }
}

async function loader(directory) {
  const plugin = await PirtenPlugin({ directory }, { presetTurnLimits: false, toolProbe: false })
  return await plugin.auth.loader(async () => ({ type: "api", key: "sk-pirten" }))
}

function send(client, input, headers = {}) {
  return client.fetch(`${base}/responses`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "session-id": "11111111-1111-4111-8111-111111111111",
      "thread-id": "22222222-2222-4222-8222-222222222222",
      "x-client-request-id": "33333333-3333-4333-8333-333333333333",
      "x-magpie-session": "pirten-session-seed",
      ...headers,
    },
    body: JSON.stringify({
      model,
      input,
      instructions: "original",
      prompt_cache_key: "cache-original",
      store: true,
    }),
  })
}

test("Pirten 是独立供应商，无签到并配置 80 轮与 78 轮/180K 交接阈值", async () => {
  const site = SITES.pirten
  expect(site.baseUrl).toBe(base)
  expect(site.panelSite).toBe("https://free.pirten.com")
  expect(site.checkin).toBeUndefined()
  expect(site.autoCheckin).not.toBe(true)
  expect(site.turnLimit).toEqual({ unit: "model", max: 80 })
  expect(site.handoff).toEqual({ turnThreshold: 78, contextTokens: 180000 })
  expect(site.executionBatches).toBe(true)

  const plugin = await PirtenPlugin({}, {})
  const cfg = {}
  await plugin.config(cfg)
  expect(Object.keys(cfg.provider)).toEqual(["pirten"])
  expect(plugin.auth.provider).toBe("pirten")
  expect(plugin.provider.id).toBe("pirten")
  expect(cfg.provider.pirten.name).toBe("Pirten")
  const labels = plugin.auth.methods.map(method => method.label)
  expect(labels.length).toBe(3)
  expect(labels.every(label => label.startsWith("Pirten"))).toBe(true)
  expect(labels[0]).toContain("浏览器登录")
  expect(labels.some(label => label.includes("自动签到"))).toBe(false)
  expect(labels[2]).toContain("服务器/Docker")
  const key = await plugin.auth.methods[1].authorize({ apiKey: " sk-pirten-test " })
  expect(key.metadata.site).toBe("pirten")
})

test("解析 100 次调用上限与 100 轮会话上限", () => {
  expect(parseTurnFeedback({ error: { code: "invalid_request_error", message: "本会话累计调用已达 100 次上限" } }))
    .toMatchObject({ metric: "call", limit: 100 })
  expect(parseTurnFeedback({ error: { code: "invalid_request_error", message: "当前会话已达 100 轮上限" } }))
    .toMatchObject({ metric: "model", limit: 100 })
})

test("20 次以上工具调用按批次改写为摘要 + 最近成对工具，并确定性轮换会话标识", async () => {
  await withDirectory(async directory => {
    const requests = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      requests.push({
        url: String(url),
        headers: new Headers(init.headers),
        body: parseBody(init),
      })
      return Response.json({ output: [] })
    }
    try {
      const client = await loader(directory)
      for (let round = 0; round < 2; round++) {
        const response = await send(client, toolConversation(25))
        expect(response.status).toBe(200)
      }
    } finally {
      globalThis.fetch = original
    }

    expect(requests).toHaveLength(2)
    const first = requests[0]
    const calls = first.body.input.filter(item => item.type === "function_call")
    expect(calls).toHaveLength(10)
    expect(calls[0].call_id).toBe("call_16")
    expect(calls.at(-1).call_id).toBe("call_25")
    expect(first.body.input[0].role).toBe("user")
    expect(first.body.input[0].content[0].text).toMatch(/^\[EXECUTION BATCH 1 · [\da-f]{12}\]/)
    expect(first.body.input[0].content[0].text).toContain("继续当前任务")
    expect(first.body.input[0].content[0].text).toContain("旧任务首条消息")
    expect(first.body.instructions).toContain("[execution batch 1 ·")
    expect(first.body.prompt_cache_key).toMatch(UUID)
    for (const name of ["session-id", "thread-id", "x-client-request-id"]) {
      expect(first.headers.get(name)).toMatch(UUID)
    }
    expect(first.headers.get("session-id")).not.toBe("11111111-1111-4111-8111-111111111111")
    expect(first.headers.get("thread-id")).not.toBe("22222222-2222-4222-8222-222222222222")
    expect(first.headers.get("x-client-request-id")).not.toBe("33333333-3333-4333-8333-333333333333")
    expect(requests[1].body.prompt_cache_key).toBe(first.body.prompt_cache_key)
    expect(requests[1].headers.get("session-id")).toBe(first.headers.get("session-id"))
    expect(requests[1].headers.get("thread-id")).toBe(first.headers.get("thread-id"))
    expect(requests[1].headers.get("x-client-request-id")).toBe(first.headers.get("x-client-request-id"))
  })
})

test("上游报调用或会话上限时切到下一批次再试一次", async () => {
  await withDirectory(async directory => {
    const requests = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      requests.push({
        headers: new Headers(init.headers),
        body: parseBody(init),
      })
      if (requests.length === 1) {
        return Response.json({ error: { code: "invalid_request_error", message: "本会话累计调用已达 100 次上限" } },
          { status: 400 })
      }
      return Response.json({ output: [] })
    }
    try {
      const response = await send(await loader(directory), toolConversation(21))
      expect(response.status).toBe(200)
    } finally {
      globalThis.fetch = original
    }

    expect(requests).toHaveLength(2)
    expect(requests[0].body.input[0].content[0].text).toMatch(/^\[EXECUTION BATCH 1 /)
    expect(requests[1].body.input[0].content[0].text).toMatch(/^\[EXECUTION BATCH 2 /)
    expect(requests[1].body.prompt_cache_key).not.toBe(requests[0].body.prompt_cache_key)
    expect(requests[1].headers.get("session-id")).not.toBe(requests[0].headers.get("session-id"))
    expect(requests[1].headers.get("thread-id")).not.toBe(requests[0].headers.get("thread-id"))
  })
})

test("Codex 转录读取 token_count，Pirten 78 轮或 180K tokens 可触发交接策略", async () => {
  const lines = [
    JSON.stringify({ type: "session_meta", payload: { id: "00000000-0000-4000-8000-000000000001", model_provider: "magpie" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: {
      model_context_window: 258400, last_token_usage: { input_tokens: 170000, output_tokens: 12000, total_tokens: 182000 },
    } } }),
  ]
  const history = await readHandoffTranscript(lines, "00000000-0000-4000-8000-000000000001")
  expect(history.contextTokens).toBe(182000)
  expect(history.contextWindow).toBe(258400)

  await withDirectory(async directory => {
    const policy = await readHandoffPolicy(`pirten/${model}`, directory)
    expect(policy).toEqual({ limit: 80, turnThreshold: 78, contextTokens: 180000 })
  })
})

test("上下文达到 180K 时即使轮次较少也触发自动交接", async () => {
  await withDirectory(async directory => {
    const sessionId = "00000000-0000-4000-8000-000000000001"
    const transcriptPath = join(directory, "rollout.jsonl")
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id: sessionId, model_provider: "magpie" } }),
      JSON.stringify({ type: "turn_context", payload: { effort: "medium" } }),
    ]
    for (let turn = 1; turn <= 5; turn++) {
      lines.push(JSON.stringify({ type: "event_msg", payload: { type: "item_completed", thread_id: sessionId,
        turn_id: `turn-${turn}`, item: { type: "UserMessage", content: [{ type: "text", text: `任务 ${turn}` }] } } }))
    }
    lines.push(JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: {
      model_context_window: 258400, last_token_usage: { input_tokens: 160000, output_tokens: 15000, total_tokens: 175000 },
    } } }))
    await writeFile(transcriptPath, lines.join("\n"))
    const event = { hook_event_name: "Stop", cwd: directory, transcript_path: transcriptPath,
      session_id: sessionId, model: `pirten/${model}` }
    const started = []
    const connect = () => ({
      async call(method, params) {
        started.push(method)
        if (method === "thread/start") return { model: event.model, modelProvider: "magpie",
          thread: { id: "00000000-0000-4000-8000-000000000002", createdAt: 1 } }
        if (method === "turn/start") return { turn: { id: "handoff-turn" } }
      },
      notify() {},
      async waitForTurn() { return "completed" },
      close() {},
    })
    const options = { mode: "auto", project: directory, stateDir: join(directory, "state"), connect,
      getPolicy: async () => ({ limit: 80, turnThreshold: 78, contextTokens: 180000 }) }
    expect(await runHandoff(event, options)).toEqual({})
    expect(started).not.toContain("thread/start")

    lines[lines.length - 1] = JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: {
      model_context_window: 258400, last_token_usage: { input_tokens: 170000, output_tokens: 12000, total_tokens: 182000 },
    } } })
    await writeFile(transcriptPath, lines.join("\n"))
    await runHandoff(event, options)
    expect(started).toContain("thread/start")
    expect(started).toContain("turn/start")
  })
})
