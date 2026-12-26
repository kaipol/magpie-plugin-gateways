import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { PirtenPlugin, XingchiPlugin } from "../index.mjs"
import { onRequest as compactOnRequest } from "../pirten-compact.middleware.mjs"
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
  expect(site.dropUltra).toBe(true)
  expect(site.contextLimit).toEqual({ context: 250000, input: 250000, output: 128000 })
  expect(site.handoff).toEqual({ turnThreshold: 78, contextTokens: 180000 })

  const plugin = await PirtenPlugin({}, {})
  const cfg = {}
  await plugin.config(cfg)
  expect(Object.keys(cfg.provider)).toEqual(["pirten"])
  expect(cfg.provider.pirten.models[model].variants.ultra).toBeUndefined()
  expect(cfg.provider.pirten.models[model].variants.max).toEqual({})
  expect(cfg.provider.pirten.models[model].variants.persistent).toEqual({})
  expect(cfg.provider.pirten.models[model].limit).toEqual({ context: 250000, input: 250000, output: 128000 })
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
      const client = await loader(directory, { sessionContinuity: false })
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
      expect(JSON.stringify(bodies[0].input)).not.toContain("EXECUTION BATCH")
      // sessionContinuity 无损检查点生效：检查点里完整保留 RULE，且可见原生工具轮低于 80
      expect(JSON.stringify(bodies[0].input[0])).toContain(RULE)
      expect(bodies[0].input.filter(item => item.type === "function_call").length).toBeLessThan(80)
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
        const response = await send(await loader(directory, { sessionContinuity: false }), toolConversation(95))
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

test("Pirten 不列 ultra 且把 ultra 降为 max、去掉子代理工具；保留 max 与 persistent", async () => {
  await withDirectory(async directory => {
    const bodies = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: model }] })
      bodies.push(parseBody(init))
      return Response.json({ output: [] })
    }
    try {
      const plugin = await PirtenPlugin({ directory }, { toolProbe: false })
      const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-pirten-efforts" }))
      const models = await plugin.provider.models({ models: {} }, { auth: { type: "api", key: "sk-pirten-efforts" } })
      expect(models[model].limit.context).toBe(250000)
      expect(models[model].limit.input).toBe(250000)
      expect(models[model].variants.ultra).toBeUndefined()
      for (const effort of ["ultra", "max", "persistent"]) {
        expect((await send(client, toolConversation(2), {}, {
          reasoning: { effort },
          tools: [
            { type: "function", name: "read_file", parameters: { type: "object" } },
            { type: "function", name: "multi_agent_spawn", parameters: { type: "object" } },
            { type: "function", name: "spawn_subagent", parameters: { type: "object" } },
          ],
        })).status).toBe(200)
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
    expect(bodies[0].reasoning.effort).toBe("max")
    expect(bodies[1].reasoning.effort).toBe("max")
    expect(bodies[2].reasoning.effort).toBe("persistent")
    for (const b of bodies.slice(0, 3)) {
      expect(b.tools.map(t => t.name)).toEqual(["read_file"])
    }
    expect(bodies[3].reasoning.effort).toBe("max")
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
    expect(policy).toEqual({ limit: 100, turnThreshold: 78, contextTokens: 180000, direct: false })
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

const COMPACT_TEXT = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\nBe concise, structured, and focused on helping the next LLM seamlessly continue the work."

test("网关中间件把发往 Pirten 的压缩请求改道到 compactModel，普通对话与其他供应商不受影响", () => {
  const triggerBody = { model: "pirten/gpt-6.3-astra", input: [{ type: "compaction_trigger" }] }
  expect(compactOnRequest({ ...triggerBody, input: [...triggerBody.input] }, { model: "pirten/gpt-6.3-astra" })).toMatchObject({
    model: "qingxiang/gpt-6.1-sol",
  })

  // 自定义备用模型（经 Magpie 路由，用备用供应商自己的账号）
  const customBody = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: COMPACT_TEXT }] }
  expect(compactOnRequest({ ...customBody, input: [...customBody.input] }, {
    model: "pirten/gpt-6.3-astra", options: { compactModel: "apifuli/gpt-6.1-sol" },
  })).toMatchObject({ model: "apifuli/gpt-6.1-sol" })

  // request_kind 元数据压缩请求也识别
  const metaBody = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "summarize" }],
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) } }
  expect(compactOnRequest({ ...metaBody, input: [...metaBody.input], client_metadata: { ...metaBody.client_metadata } },
    { model: "pirten/gpt-6.3-astra" })).toMatchObject({ model: "qingxiang/gpt-6.1-sol" })

  // 其他供应商不改道
  expect(compactOnRequest({ model: "xingchi/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] }, { model: "xingchi/gpt-6.1-sol" })).toBeUndefined()

  // 压缩完成后的普通对话里带着历史 compaction 项：绝不能误判成压缩请求而改道！
  const followup = { model: "pirten/gpt-6.3-astra", input: [
    { role: "user", content: "原始任务" },
    { type: "compaction", encrypted_content: "magpie1:SGVsbG8" },
    { role: "user", content: "请继续下一步" },
  ] }
  expect(compactOnRequest({ ...followup, input: [...followup.input] }, { model: "pirten/gpt-6.3-astra" })).toBeUndefined()

  // 非法 compactModel（空串或指回 pirten 自己）→ ctx.reject(409)，绝不打 Pirten
  for (const bad of ["", "pirten/gpt-6.3-astra"]) {
    const rejects = []
    const ctx = { model: "pirten/gpt-6.3-astra", options: { compactModel: bad }, reject: (status, message) => { rejects.push([status, message]); return {} } }
    compactOnRequest({ model: "pirten/gpt-6.3-astra", input: [{ type: "compaction_trigger" }] }, ctx)
    expect(rejects).toHaveLength(1)
    expect(rejects[0][0]).toBe(409)
    expect(rejects[0][1]).toContain("Pirten 不支持上下文压缩")
  }

  // passthrough 显式允许时中间件不干预
  expect(compactOnRequest({ ...triggerBody }, { model: "pirten/gpt-6.3-astra", options: { compactModel: "passthrough" } })).toBeUndefined()
})

test("直达 Pirten loader 的压缩请求被本地拦截，不向 Pirten 发出网络请求", async () => {
  await withDirectory(async directory => {
    let calls = 0
    const original = globalThis.fetch
    globalThis.fetch = async () => { calls++; return Response.json({ output: [] }) }
    try {
      const client = await loader(directory)
      const res = await send(client, [{ role: "user", content: "历史" }, { type: "compaction_trigger" }])
      expect(res.status).toBe(503)
      expect((await res.json()).error.code).toBe("pirten_compaction_blocked")
      expect(calls).toBe(0)

      // 后续普通轮次携带历史 compaction 项时正常发送，且历史检查点被展开为纯文本
      const text = "早期完成了登录模块"
      const b64 = Buffer.from(text, "utf8").toString("base64url")
      const followup = await send(client, [
        { role: "user", content: "原始任务" },
        { type: "compaction", id: "cmp_1", encrypted_content: `magpie1:${b64}` },
        { role: "user", content: "请继续实现退出功能" },
      ])
      expect(followup.status).toBe(200)
      expect(calls).toBe(1)
    } finally {
      globalThis.fetch = original
    }
  })
})

test("loader 将历史 compaction 检查点展开为文本且不残留未知 compaction 类型", async () => {
  await withDirectory(async directory => {
    const sent = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => { sent.push(parseBody(init)); return Response.json({ output: [] }) }
    try {
      const client = await loader(directory)
      const text = "早期完成了登录模块与单测"
      const b64 = Buffer.from(text, "utf8").toString("base64url")
      await send(client, [
        { role: "user", content: "原始任务" },
        { type: "compaction", id: "cmp_1", encrypted_content: `magpie1:${b64}` },
        { role: "user", content: "请继续实现退出功能" },
      ])
    } finally {
      globalThis.fetch = original
    }
    expect(sent).toHaveLength(1)
    expect(sent[0].input.some(item => item?.type === "compaction")).toBe(false)
    const texts = sent[0].input.filter(i => i.role === "user").map(i => JSON.stringify(i.content)).join("\n")
    expect(texts).toContain("早期完成了登录模块与单测")
    expect(texts).toContain("请继续实现退出功能")
  })
})

test("显式 --direct-pirten 支持非 Magpie 直连供应商（如 OpenAI provider 直连 free.pirten.com），默认仍拒绝", async () => {
  await withDirectory(async directory => {
    const barePolicy = await readHandoffPolicy(model, directory, undefined, {}, { allowDirectPirten: true })
    expect(barePolicy).toEqual({ limit: 100, turnThreshold: 78, contextTokens: 180000, direct: true })
    expect(await readHandoffPolicy(model, directory, undefined, {}, { allowDirectPirten: false })).toBeUndefined()

    const sessionId = "00000000-0000-4000-8000-000000000011"
    const transcriptPath = join(directory, "direct-rollout.jsonl")
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id: sessionId, model_provider: "OpenAI" } }),
    ]
    for (let turn = 1; turn <= 78; turn++) {
      lines.push(JSON.stringify({ type: "event_msg", payload: { type: "item_completed", thread_id: sessionId,
        turn_id: `turn-${turn}`, item: { type: "UserMessage", content: [{ type: "text", text: `请求 ${turn}` }] } } }))
    }
    await writeFile(transcriptPath, lines.join("\n"))
    const event = { hook_event_name: "Stop", cwd: directory, transcript_path: transcriptPath,
      session_id: sessionId, model }

    // 未开 allowDirectPirten 时非 Magpie 会话直接忽略
    expect(await runHandoff(event, { mode: "auto", project: directory, stateDir: join(directory, "s1"),
      connect: () => { throw new Error("不应连接") }, getPolicy: async () => barePolicy })).toEqual({})

    const started = []
    const connect = () => ({
      async call(method, params) {
        started.push([method, params])
        if (method === "thread/start") return { model, modelProvider: "OpenAI",
          thread: { id: "00000000-0000-4000-8000-000000000012", createdAt: 1 } }
        if (method === "turn/start") return { turn: { id: "handoff-turn" } }
      },
      notify() {},
      async waitForTurn() { return "completed" },
      close() {},
    })
    const result = await runHandoff(event, { mode: "auto", project: directory, stateDir: join(directory, "s2"),
      connect, allowDirectPirten: true, getPolicy: async () => barePolicy })
    expect(result.systemMessage).toContain("已创建网关续接会话")
    const startParams = started.find(([m]) => m === "thread/start")?.[1]
    expect(startParams.modelProvider).toBe("OpenAI")
    expect(startParams.model).toBe(model)
  })
})
