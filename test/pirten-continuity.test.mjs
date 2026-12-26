import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import { PirtenPlugin, XingchiPlugin } from "../index.mjs"
import {
  PIRTEN_CHECKPOINT_FOOTER,
  PIRTEN_CHECKPOINT_HEADER,
  SessionAliasPool,
  countPirtenModelTurns,
  enforcePirtenTokenBudget,
  estimatePirtenTokens,
  foldPirtenLosslessHistory,
  isPirtenCheckpointItem,
  isPirtenContextLimitMessage,
} from "../pirten-continuity.mjs"

const base = "https://free.pirten.com/v1"
const model = "gpt-6.3-astra"
const RULE = "同一会话内需连续完成 15~100 轮助手回复（含工具调用）再结束会话；注意尽量满足这个要求"
const CALL_LIMIT_TEXT = "Pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）"
const TURN_LIMIT_TEXT = "Pirten: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）"

const parseBody = init => JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))

function makeHistory(modelTurns, { trailingUser = false } = {}) {
  const input = [{ role: "user", content: `原始任务。重要约束：${RULE}。目录在 src/project-alpha 下。` }]
  for (let turn = 1; turn <= modelTurns; turn++) {
    input.push({ type: "reasoning", id: `rs_${turn}`, summary: [{ type: "summary_text", text: `思考第 ${turn} 步` }], encrypted_content: `enc_${turn}` })
    input.push({ type: "function_call", id: `fc_${turn}`, call_id: `call_${turn}`, name: "shell", arguments: JSON.stringify({ cmd: `ls step-${turn}` }) })
    input.push({ type: "function_call_output", call_id: `call_${turn}`, output: `结果 ${turn}: ok` })
  }
  if (trailingUser) input.push({ role: "user", content: "请继续执行下一步工具调用" })
  return input
}

function assertPairedTools(input) {
  const calls = new Set()
  for (const item of input) {
    if (item.type === "function_call") calls.add(item.call_id)
    if (item.type === "function_call_output") expect(calls.has(item.call_id)).toBe(true)
  }
}

async function withDirectory(check) {
  const directory = await mkdtemp(join(tmpdir(), "pirten-cont-"))
  try {
    await check(directory)
  } finally {
    const target = await realpath(directory)
    const within = relative(await realpath(tmpdir()), target)
    if (isAbsolute(within) || within.startsWith("..") || !within.startsWith("pirten-cont-")) {
      throw new Error("Fixture cleanup escaped its temporary directory")
    }
    await rm(target, { recursive: true, force: true })
  }
}

async function makeLoader(directory, options = {}, factory = PirtenPlugin, apiKey = "sk-pirten-cont") {
  const pool = new SessionAliasPool({ rotateEvery: 90 })
  const plugin = await factory({ directory }, { presetTurnLimits: true, toolProbe: false, sessionAliasPool: pool, ...options })
  const client = await plugin.auth.loader(async () => ({ type: "api", key: apiKey }))
  return { client, pool }
}

function post(client, input, headers = {}, extra = {}) {
  return client.fetch(`${base}/responses`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "session-id": "zcode-session-0001",
      ...headers,
    },
    body: JSON.stringify({ model, input, stream: false, store: true, ...extra }),
  })
}

test("无损检查点折叠：不摘要、不截断原文，保留最近原生轮且检查点跨轮字节稳定", () => {
  const input = makeHistory(110, { trailingUser: true })
  const folded = foldPirtenLosslessHistory(input, { triggerTurns: 80, retainTurns: 14 })
  expect(folded).not.toBe(input)
  expect(isPirtenCheckpointItem(folded[0])).toBe(true)
  expect(folded[0].content[0].text).toContain(PIRTEN_CHECKPOINT_HEADER)
  expect(folded[0].content[0].text.endsWith(PIRTEN_CHECKPOINT_FOOTER)).toBe(true)
  // 约束原文、早期工具参数与结果原文完整出现在 JSON 检查点里
  const jsonBody = folded[0].content[0].text.slice(PIRTEN_CHECKPOINT_HEADER.length, -PIRTEN_CHECKPOINT_FOOTER.length)
  expect(jsonBody).toContain(RULE)
  expect(jsonBody).toContain("src/project-alpha")
  const records = jsonBody.split("\n").map(line => JSON.parse(line).item)
  expect(records.some(r => String(r.arguments ?? "").includes("ls step-1"))).toBe(true)
  expect(records.some(r => r.output === "结果 1: ok")).toBe(true)
  // 归档里的旧密文被剥离（不在检查点文本里），但原生尾部 reasoning 保留
  expect(jsonBody).not.toContain('"encrypted_content"')
  assertPairedTools(folded)
  expect(countPirtenModelTurns(folded)).toBeLessThan(80)
  expect(countPirtenModelTurns(folded)).toBeGreaterThan(0)

  // 固定步长：追加 20 个新工具调用（未跨下一个步长边界）后检查点字节完全一致
  const more = [...input]
  for (let t = 111; t <= 130; t++) {
    more.push({ type: "function_call", id: `fc_${t}`, call_id: `call_${t}`, name: "shell", arguments: "{}" })
    more.push({ type: "function_call_output", call_id: `call_${t}`, output: "ok" })
  }
  const folded2 = foldPirtenLosslessHistory(more, { triggerTurns: 80, retainTurns: 14 })
  expect(folded2[0].content[0].text).toBe(folded[0].content[0].text)
  expect(countPirtenModelTurns(folded2)).toBeLessThan(80)
})

test("loader 默认在 80 模型轮时把长会话折成无损检查点发往 Pirten，星驰不受影响", async () => {
  await withDirectory(async directory => {
    const sent = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), body: parseBody(init) })
      return Response.json({ status: "completed", output: [] })
    }
    try {
      const { client } = await makeLoader(directory)
      expect((await post(client, makeHistory(95), {}, { prompt_cache_key: "pc-long-1" })).status).toBe(200)
      // 未达 80 轮不折叠
      expect((await post(client, makeHistory(30), {}, { prompt_cache_key: "pc-short-1" })).status).toBe(200)
      // 星驰保持自身原有打包逻辑（不触发 Pirten 检查点格式）
      const xc = await makeLoader(directory, {}, XingchiPlugin, "sk-xc-cont")
      expect((await xc.client.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: makeHistory(95), prompt_cache_key: "pc-xc" }),
      })).status).toBe(200)
    } finally {
      globalThis.fetch = original
    }

    expect(sent).toHaveLength(3)
    const longInput = sent[0].body.input
    expect(isPirtenCheckpointItem(longInput[0])).toBe(true)
    expect(countPirtenModelTurns(longInput)).toBeLessThan(80)
    assertPairedTools(longInput)
    expect(JSON.stringify(sent[1].body.input)).not.toContain("pirten-continuation-checkpoint")
    expect(JSON.stringify(sent[2].body.input)).not.toContain("pirten-continuation-checkpoint")
  })
})

test("会话别名每 90 次请求主动轮换一次，同别名期间所有请求共享且 input 不变", async () => {
  await withDirectory(async directory => {
    const keys = []
    const bodies = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const b = parseBody(init)
      keys.push({ pc: b.prompt_cache_key, sid: new Headers(init.headers).get("session_id"), xsid: new Headers(init.headers).get("x-session-id") })
      bodies.push(b.input)
      return Response.json({ status: "completed", output: [] })
    }
    try {
      const { client } = await makeLoader(directory)
      for (let i = 1; i <= 91; i++) {
        expect((await post(client, [{ role: "user", content: "第 1 个问题" }, { role: "user", content: `追问 ${i}` }], { "session-id": "sess-alpha-91" })).status).toBe(200)
      }
    } finally {
      globalThis.fetch = original
    }
    for (let i = 0; i < 90; i++) {
      expect(keys[i].pc).toBe(keys[0].pc)
      expect(keys[i].sid).toBe(keys[0].pc)
      expect(keys[i].xsid).toBe(keys[0].pc)
    }
    expect(keys[90].pc).not.toBe(keys[0].pc)
    expect(keys[90].sid).toBe(keys[90].pc)
    expect(bodies[90][0].content).toBe("第 1 个问题")
  })
})

test("撞 100 次累计调用 400 时自动轮换别名并以完整原历史静默重试，客户端拿到 200", async () => {
  await withDirectory(async directory => {
    const calls = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const b = parseBody(init)
      calls.push(b)
      if (calls.length === 1) {
        return Response.json({ error: { code: "invalid_request_error", message: CALL_LIMIT_TEXT } }, { status: 400 })
      }
      return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }] })
    }
    try {
      const { client } = await makeLoader(directory)
      const input = makeHistory(30)
      const res = await post(client, input, { "session-id": "sess-retry-100" }, { prompt_cache_key: "orig-cache-key" })
      expect(res.status).toBe(200)
      expect((await res.json()).status).toBe("completed")
    } finally {
      globalThis.fetch = original
    }
    expect(calls).toHaveLength(2)
    expect(calls[0].prompt_cache_key).not.toBe("orig-cache-key")
    expect(calls[1].prompt_cache_key).not.toBe(calls[0].prompt_cache_key)
    // 第二次请求保留全部原始工具调用与原生用户消息，没有折叠（30 < 80）
    expect(calls[1].input.filter(x => x.type === "function_call")).toHaveLength(30)
    expect(JSON.stringify(calls[1].input)).not.toContain("pirten-continuation-checkpoint")
    expect(calls[1].input[0].content).toContain(RULE)
  })
})

test("HTTP 200 SSE response.failed 报累计调用上限也能零输出自动轮换重试", async () => {
  await withDirectory(async directory => {
    let attempts = 0
    const original = globalThis.fetch
    globalThis.fetch = async () => {
      attempts++
      if (attempts === 1) {
        const failed = { type: "response.failed", response: { status: "failed", error: { code: "rate_limit_exceeded", message: "本会话累计调用已达 100 次上限，请新开会话继续" } } }
        return new Response(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}\n\n`, {
        status: 200, headers: { "content-type": "text/event-stream" },
      })
    }
    try {
      const { client } = await makeLoader(directory)
      const res = await post(client, makeHistory(20), { "session-id": "sess-sse-limit" })
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain("response.completed")
      expect(text).not.toContain("response.failed")
      expect(attempts).toBe(2)
    } finally {
      globalThis.fetch = original
    }
  })
})

test("并发请求同时撞 100 次上限时去重轮换：共用一个新别名而非各自轮换", async () => {
  await withDirectory(async directory => {
    const byAlias = new Map()
    let initialAlias = null
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const b = parseBody(init)
      if (initialAlias === null) initialAlias = b.prompt_cache_key
      byAlias.set(b.prompt_cache_key, (byAlias.get(b.prompt_cache_key) ?? 0) + 1)
      if (b.prompt_cache_key === initialAlias) {
        return Response.json({ error: { code: "invalid_request_error", message: CALL_LIMIT_TEXT } }, { status: 400 })
      }
      return Response.json({ status: "completed", output: [] })
    }
    try {
      const { client } = await makeLoader(directory)
      const [r1, r2] = await Promise.all([
        post(client, makeHistory(10), { "session-id": "sess-concurrent" }),
        post(client, makeHistory(12), { "session-id": "sess-concurrent" }),
      ])
      expect(r1.status).toBe(200)
      expect(r2.status).toBe(200)
    } finally {
      globalThis.fetch = original
    }
    // 初始别名收到 2 次（都 400）；若并发去重生效，两个重试共用唯一 1 个新别名（共 2 个 key，各发 2 次）
    expect(byAlias.size).toBe(2)
    expect([...byAlias.values()]).toEqual([2, 2])
  })
})

test("撞 100 轮 turn_limit 时强制应急折叠保留最近 4 轮并换别名重试一次", async () => {
  await withDirectory(async directory => {
    const bodies = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      bodies.push(parseBody(init))
      if (bodies.length === 1) {
        return Response.json({ error: { code: "session_turn_limit_exceeded", message: TURN_LIMIT_TEXT } }, { status: 400 })
      }
      return Response.json({ status: "completed", output: [] })
    }
    try {
      // 关掉前缀折叠触发以便直接测试撞轮次兜底（设 triggerTurns 极大不易，用 40 轮但首轮 mock 拒绝）
      const { client } = await makeLoader(directory)
      const res = await post(client, makeHistory(40), { "session-id": "sess-turn-limit" })
      expect(res.status).toBe(200)
    } finally {
      globalThis.fetch = original
    }
    expect(bodies).toHaveLength(2)
    expect(bodies[1].prompt_cache_key).not.toBe(bodies[0].prompt_cache_key)
    expect(countPirtenModelTurns(bodies[1].input)).toBeLessThanOrEqual(5)
    assertPairedTools(bodies[1].input)
  })
})

test("会话别名轮换重试仍失败时返回 503 供路由切换，不让 Magpie 按 400/429 停止或休息 15 分钟", async () => {
  await withDirectory(async directory => {
    let upstream = 0
    const original = globalThis.fetch
    globalThis.fetch = async () => {
      upstream++
      return Response.json({ error: { code: "invalid_request_error", message: CALL_LIMIT_TEXT } }, { status: 400 })
    }
    try {
      const { client } = await makeLoader(directory)
      const res = await post(client, makeHistory(20), { "session-id": "sess-exhausted" })
      expect(res.status).toBe(503)
      const body = await res.json()
      expect(body.error.code).toBe("pirten_call_boundary")
      expect(JSON.stringify(body)).not.toMatch(/上限|额度|用量|\blimit\b|\bquota\b/i)
    } finally {
      globalThis.fetch = original
    }
    expect(upstream).toBe(3) // 首次 + 最多 2 次别名重试
  })
})

test("显式 sessionContinuity: false 恢复纯透传行为（不轮换别名、不折叠、100 次 400 原样返回）", async () => {
  await withDirectory(async directory => {
    const bodies = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      bodies.push(parseBody(init))
      return Response.json({ error: { code: "invalid_request_error", message: CALL_LIMIT_TEXT } }, { status: 400 })
    }
    try {
      const { client } = await makeLoader(directory, { sessionContinuity: false })
      const input = makeHistory(100)
      const res = await post(client, input, { "session-id": "sess-passthrough" }, { prompt_cache_key: "keep-pc" })
      expect(res.status).toBe(400)
    } finally {
      globalThis.fetch = original
    }
    expect(bodies).toHaveLength(1)
    expect(bodies[0].prompt_cache_key).toBe("keep-pc")
    expect(bodies[0].input.filter(x => x.type === "function_call")).toHaveLength(100)
    expect(JSON.stringify(bodies[0].input)).not.toContain("pirten-continuation-checkpoint")
  })
})

test("全局 options 被 Magpie 写入 preserveHistory/sessionContinuity 时也不会误关星驰打包或开启星驰续跑折叠", async () => {
  await withDirectory(async directory => {
    const bodies = []
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      bodies.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    try {
      const { client } = await makeLoader(directory, {
        preserveHistory: true, sessionContinuity: true, historyPacking: true, presetTurnLimits: true,
      }, XingchiPlugin, "sk-xc-global-opts")
      const longInput = []
      for (let t = 1; t <= 120; t++) {
        longInput.push({ type: "function_call", id: `fc_${t}`, call_id: `c_${t}`, name: "shell", arguments: "{}" })
        longInput.push({ type: "function_call_output", call_id: `c_${t}`, output: "ok" })
      }
      expect((await client.fetch("https://api.xingchiapi.com/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: longInput }),
      })).status).toBe(200)
    } finally {
      globalThis.fetch = original
    }
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0].input)).not.toContain("pirten-continuation-checkpoint")
    // 星驰按自身预设打包历史，不会原样塞 120 个工具调用
    expect(bodies[0].input.filter(x => x.type === "function_call").length).toBeLessThan(120)
  })
})

const CTX_LIMIT_TEXT = "Pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）"

function makeHeavyHistory(modelTurns, outputChars = 8000) {
  const input = [{ role: "user", content: `原始任务。重要约束：${RULE}。` }]
  for (let t = 1; t <= modelTurns; t++) {
    input.push({ type: "function_call", id: `fc_${t}`, call_id: `call_${t}`, name: "read_file", arguments: JSON.stringify({ path: `src/file-${t}.ts` }) })
    input.push({ type: "function_call_output", call_id: `call_${t}`, output: `文件内容${t}:` + "代码行 abc def ".repeat(Math.ceil(outputChars / 14)).slice(0, outputChars) })
  }
  input.push({ role: "user", content: `最新指令 ${modelTurns}：请继续下一步` })
  return input
}

test("250K 上下文上限识别准确，token 预算函数主动压缩归档且保留 user 原文与工具配对", () => {
  expect(isPirtenContextLimitMessage(CTX_LIMIT_TEXT)).toBe(true)
  expect(isPirtenContextLimitMessage("Pirten: 你今日的免费额度已用完，北京时间零点恢复")).toBe(false)
  expect(isPirtenContextLimitMessage(CALL_LIMIT_TEXT)).toBe(false)
  expect(isPirtenContextLimitMessage(TURN_LIMIT_TEXT)).toBe(false)

  const input = makeHeavyHistory(40, 8000)
  expect(enforcePirtenTokenBudget(input, { maxTokens: 500000 })).toBe(input)
  const budgeted = enforcePirtenTokenBudget(input, { maxTokens: 30000, overheadTokens: 3000 })
  expect(isPirtenCheckpointItem(budgeted[0])).toBe(true)
  assertPairedTools(budgeted)
  const text = JSON.stringify(budgeted)
  expect(text).toContain(RULE)
  expect(text).toContain("最新指令 40：请继续下一步")
  expect(text).toContain("excerpted for context budget")
  expect(estimatePirtenTokens(text) + 3000).toBeLessThan(30000)
  expect(countPirtenModelTurns(budgeted)).toBeLessThanOrEqual(40)
})

test("未到 80 轮但 token 超预算时提前折档发送；撞 250K 上限自动缩减换别名静默重试，后续请求沿用学习预算", async () => {
  await withDirectory(async directory => {
    const bodies = []
    let failCount = 1
    const original = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const b = parseBody(init)
      bodies.push(b)
      if (failCount-- > 0) return Response.json({ error: { message: CTX_LIMIT_TEXT } }, { status: 400 })
      return Response.json({ status: "completed", output: [] })
    }
    try {
      const { client } = await makeLoader(directory, { pirtenMaxInputTokens: 60000 })
      const heavy = makeHeavyHistory(30, 9000)
      const res = await post(client, heavy, { "session-id": "zcode-ctx-250k-retry-unique-1" })
      expect(res.status).toBe(200)
      expect(bodies).toHaveLength(2)
      // 第一次发送前就已按 60K token 预算折档（无需等到 80 轮），撞 250K 后第二次更小且换了新别名
      expect(isPirtenCheckpointItem(bodies[0].input[0])).toBe(true)
      expect(JSON.stringify(bodies[1].input).length).toBeLessThan(JSON.stringify(bodies[0].input).length)
      expect(bodies[1].prompt_cache_key).not.toBe(bodies[0].prompt_cache_key)
      expect(JSON.stringify(bodies[1].input)).toContain(RULE)
      assertPairedTools(bodies[1].input)

      // 下一次普通请求沿用学习到的收紧预算，且同样不超过预算水位
      const res2 = await post(client, makeHeavyHistory(32, 9000), { "session-id": "zcode-ctx-250k-retry-unique-1" })
      expect(res2.status).toBe(200)
      expect(bodies).toHaveLength(3)
      expect(estimatePirtenTokens(JSON.stringify(bodies[2].input))).toBeLessThan(60000)
    } finally {
      globalThis.fetch = original
    }
  })
})

test("250K 上下文重试仍失败时返回无配额关键词的 503，避免上游「上限」触发 Magpie 休息 key 15 分钟", async () => {
  await withDirectory(async directory => {
    let calls = 0
    const original = globalThis.fetch
    globalThis.fetch = async () => {
      calls++
      return Response.json({ error: { message: CTX_LIMIT_TEXT } }, { status: 400 })
    }
    try {
      const { client } = await makeLoader(directory, { pirtenMaxInputTokens: 40000 })
      const res = await post(client, makeHeavyHistory(20, 5000), { "session-id": "zcode-ctx-250k-fail-unique-2" })
      expect(res.status).toBe(503)
      const body = await res.text()
      expect(JSON.parse(body).error.code).toBe("pirten_context_boundary")
      expect(/上限|额度|limit|quota/i.test(body)).toBe(false)
      expect(calls).toBe(3)
    } finally {
      globalThis.fetch = original
    }
  })
})
