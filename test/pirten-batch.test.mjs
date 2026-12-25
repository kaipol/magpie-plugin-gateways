import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { PirtenPlugin, XingchiPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"
import { parseTurnFeedback } from "../turn-limits.mjs"
import { readHandoffPolicy, readHandoffTranscript, runHandoff } from "../scripts/codex-handoff.mjs"
import pkg from "../package.json" with { type: "json" }

const parseBody = init => JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))
const base = "https://free.pirten.com/v1"
const model = "gpt-6.3-astra"
const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
const RULE = "同一会话内需连续完成 15~100 轮助手回复（含工具调用）再结束会话；注意尽量满足这个要求"

function toolConversation(count, { onlyFirstUser = true } = {}) {
  const input = [
    { role: "developer", content: "You are a coding agent." },
    { role: "user", content: `修复脚本并验证。重要约束：${RULE}` },
    { role: "assistant", content: "开始执行。" },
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
    if (!onlyFirstUser && step % 10 === 0 && step < count) {
      input.push({ role: "user", content: `继续第 ${step} 步之后的工具调用` })
    }
  }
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

async function loader(directory, options = {}, factory = PirtenPlugin, apiKey = "sk-pirten-default") {
  const plugin = await factory({ directory }, { presetTurnLimits: true, toolProbe: false, ...options })
  return await plugin.auth.loader(async () => ({ type: "api", key: apiKey }))
}

function send(client, input, headers = {}, extraBody = {}) {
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
      ...extraBody,
    }),
  })
}

test("Pirten 是独立供应商，无签到，默认保留原会话并配置 100 轮上限与 78 轮/180K 交接阈值", async () => {
  const site = SITES.pirten
  expect(site.baseUrl).toBe(base)
  expect(site.checkin).toBeUndefined()
  expect(site.autoCheckin).not.toBe(true)
  expect(site.turnLimit).toEqual({ unit: "model", max: 100 })
  expect(site.preserveHistory).toBe(true)
  expect(site.preserveUltra).toBe(true)
  expect(site.handoff).toEqual({ turnThreshold: 78, contextTokens: 180000 })

  const plugin = await PirtenPlugin({}, {})
  const cfg = {}
  await plugin.config(cfg)
  expect(Object.keys(cfg.provider)).toEqual(["pirten"])
  expect(cfg.provider.pirten.models[model].variants.ultra).toEqual({})
  expect(cfg.provider.pirten.models[model].variants.persistent).toEqual({})
  const labels = plugin.auth.methods.map(item => item.label)
  expect(labels.length).toBe(3)
  expect(labels.some(label => label.includes("自动签到"))).toBe(false)
  const key = await plugin.auth.methods[1].authorize({ apiKey: " sk-pirten-test " })
  expect(key.metadata.site).toBe("pirten")
})

test("解析会话累计调用上限，不误判账号每日额度或每分钟限流", () => {
  for (const message of [
    "本会话累计调用已达 100 次上限",
    "当前会话累计调用已达 100 次上限",
    "单个会话累计调用已达 100 次上限",
    "会话的累计调用次数已达到 100 次调用上限",
  ]) {
    expect(parseTurnFeedback({ error: { code: "rate_limit_exceeded", message } }))
      .toMatchObject({ metric: "call", limit: 100 })
  }
  expect(parseTurnFeedback({ error: { code: "invalid_request_error", message: "当前会话已达 100 轮上限" } }))
    .toMatchObject({ metric: "model", limit: 100 })
  expect(parseTurnFeedback({ error: { code: "rate_limit_exceeded", message: "账号每日累计调用已达 100 次上限" } }))
    .toBeUndefined()
  expect(parseTurnFeedback({ error: { code: "rate_limit_exceeded", message: "每分钟 20 轮上限" } }))
    .toBeUndefined()
  expect(parseTurnFeedback({ error: { code: "rate_limit_exceeded", message: "Too many pending requests" } }))
    .toBeUndefined()
})

test("默认 preserve：15~100 轮工具会话不改写工具调用、不替换首问、不轮换会话标识", async () => {
  await withDirectory(async directory => {
    const requests = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      requests.push({
        headers: new Headers(init.headers),
        body: parseBody(init),
      })
      return Response.json({ output: [] })
    }
    try {
      const client = await loader(directory)
      for (const count of [15, 19, 20, 25, 40, 60, 85]) {
        const response = await send(client, toolConversation(count))
        expect(response.status).toBe(200)
      }
    } finally {
      globalThis.fetch = original
    }

    expect(requests).toHaveLength(7)
    ;[15, 19, 20, 25, 40, 60, 85].forEach((expectedCalls, index) => {
      const { body, headers } = requests[index]
      const calls = body.input.filter(item => item.type === "function_call")
      expect(calls.length).toBe(expectedCalls)
      expect(calls.map(c => c.call_id)).toEqual(Array.from({ length: expectedCalls }, (_, i) => `call_${i + 1}`))
      expect(body.input.some(item => item.role === "developer")).toBe(false)
      expect(body.instructions).toContain("You are a coding agent")
      const users = body.input.filter(item => item.role === "user")
      expect(users[0].content).toContain(RULE)
      expect(JSON.stringify(body.input)).not.toContain("EXECUTION BATCH")
      expect(body.prompt_cache_key).toBe("cache-original")
      expect(headers.get("session-id")).toBe("11111111-1111-4111-8111-111111111111")
      expect(headers.get("thread-id")).toBe("22222222-2222-4222-8222-222222222222")
      expect(headers.get("x-client-request-id")).toBe("33333333-3333-4333-8333-333333333333")
    })
  })
})

test("即使宿主传入 package.json 全部默认选项（historyPacking/routeAwayLongSessions 为 true）Pirten 仍保持 preserve", async () => {
  await withDirectory(async directory => {
    const bodies = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      bodies.push(parseBody(init))
      return Response.json({ output: [] })
    }
    try {
      const plugin = await PirtenPlugin({ directory }, { ...pkg.magpie.options, toolProbe: false })
      const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-pirten-manifest-defaults" }))
      const longInput = toolConversation(120)
      expect((await send(client, longInput)).status).toBe(200)
      expect(bodies).toHaveLength(1)
      expect(bodies[0].input.filter(item => item.type === "function_call")).toHaveLength(120)
      expect(bodies[0].input.filter(item => item.role === "user")[0].content).toContain(RULE)
      expect(JSON.stringify(bodies[0].input)).not.toContain("EXECUTION BATCH")
      expect(bodies[0].prompt_cache_key).toBe("cache-original")
    } finally {
      globalThis.fetch = original
    }
  })
})

test("默认 preserve：Pirten 报 429 或 400 会话累计调用上限时原样返回，不重试、不改 502", async () => {
  for (const [status, message] of [
    [429, "当前会话累计调用已达 100 次上限"],
    [400, "本会话累计调用已达 100 次上限"],
  ]) {
    await withDirectory(async directory => {
      const requests = []
      const original = globalThis.fetch
      globalThis.fetch = async (url, init) => {
        requests.push(parseBody(init))
        return Response.json({ error: { code: "rate_limit_exceeded", message } }, { status })
      }
      try {
        const response = await send(await loader(directory), toolConversation(95))
        expect(response.status).toBe(status)
        const body = await response.json()
        expect(body.error.message).toBe(message)
        expect(body.error.code).toBe("rate_limit_exceeded")
      } finally {
        globalThis.fetch = original
      }
      expect(requests).toHaveLength(1)
      expect(requests[0].input.filter(item => item.type === "function_call")).toHaveLength(95)
      expect(requests[0].prompt_cache_key).toBe("cache-original")
    })
  }
})

test("通过率过低 403 暂停在 2 分钟冷却内本地复用响应，不再请求上游", async () => {
  const suspension = {
    error: { code: "permission_error", message: "账号因长期对话通过率过低已暂停 API 调用，如有误判请联系管理员解封" },
  }
  await withDirectory(async directory => {
    let networkCalls = 0
    const original = globalThis.fetch
    globalThis.fetch = async () => {
      networkCalls++
      return Response.json(suspension, { status: 403 })
    }
    try {
      const firstClient = await loader(directory, {}, PirtenPlugin, "sk-pirten-suspension-case")
      const first = await send(firstClient, toolConversation(5), {}, { prompt_cache_key: "pirten-suspension-key-1" })
      expect(first.status).toBe(403)
      expect((await first.json()).error.code).toBe("permission_error")
      expect(networkCalls).toBe(1)

      // 同一凭据的新 loader 实例（宿主重连场景）也命中本地冷却
      const secondClient = await loader(directory, {}, PirtenPlugin, "sk-pirten-suspension-case")
      for (let i = 0; i < 3; i++) {
        const again = await send(secondClient, toolConversation(6))
        expect(again.status).toBe(403)
        expect((await again.json())).toEqual(suspension)
      }
      expect(networkCalls).toBe(1)
    } finally {
      globalThis.fetch = original
    }
  })
})

test("Pirten 保留 ultra 与 persistent 推理档位，星驰仍按原规则把 ultra 归一成 max", async () => {
  await withDirectory(async directory => {
    const bodies = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      bodies.push(parseBody(init))
      return Response.json({ output: [] })
    }
    try {
      const pirten = await loader(directory)
      for (const effort of ["ultra", "persistent"]) {
        expect((await send(pirten, toolConversation(2), {}, { reasoning: { effort } })).status).toBe(200)
      }
      const xingchi = await loader(directory, {}, XingchiPlugin)
      expect((await xingchi.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.3-astra", input: "hi", reasoning: { effort: "ultra" } }),
      })).status).toBe(200)
    } finally {
      globalThis.fetch = original
    }
    expect(bodies[0].reasoning.effort).toBe("ultra")
    expect(bodies[1].reasoning.effort).toBe("persistent")
    expect(bodies[2].reasoning.effort).toBe("max")
  })
})

test("显式开启 batchSwitching: true 时仍按批次改写并轮换会话标识、撞限时推进批次", async () => {
  await withDirectory(async directory => {
    const requests = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      requests.push({ headers: new Headers(init.headers), body: parseBody(init) })
      if (requests.length === 3) {
        return Response.json({ error: { code: "invalid_request_error", message: "本会话累计调用已达 100 次上限" } },
          { status: 400 })
      }
      return Response.json({ output: [] })
    }
    try {
      const client = await loader(directory, { batchSwitching: true })
      expect((await send(client, toolConversation(25, { onlyFirstUser: false }))).status).toBe(200)
      expect((await send(client, toolConversation(25, { onlyFirstUser: false }))).status).toBe(200)
      // 第三次请求（>20 工具）遇到累计调用上限：显式开了批次切换时才推进批次重试
      const retried = await send(client, toolConversation(25, { onlyFirstUser: false }), { "x-magpie-session": "pirten-batch-optin-seed" })
      expect(retried.status).toBe(200)
    } finally {
      globalThis.fetch = original
    }

    const first = requests[0]
    expect(first.body.input[0].content[0].text).toMatch(/^\[EXECUTION BATCH 1 · [\da-f]{12}\]/)
    expect(first.body.input.filter(item => item.type === "function_call")).toHaveLength(10)
    expect(first.body.prompt_cache_key).toMatch(UUID)
    expect(first.headers.get("session-id")).not.toBe("11111111-1111-4111-8111-111111111111")
    expect(requests[1].body.prompt_cache_key).toBe(first.body.prompt_cache_key)

    expect(requests[3].body.input[0].content[0].text).toMatch(/^\[EXECUTION BATCH 2 /)
    expect(requests[3].body.prompt_cache_key).not.toBe(requests[2].body.prompt_cache_key)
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
    expect(policy).toEqual({ limit: 100, turnThreshold: 78, contextTokens: 180000 })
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
      getPolicy: async () => ({ limit: 100, turnThreshold: 78, contextTokens: 180000 }) }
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
