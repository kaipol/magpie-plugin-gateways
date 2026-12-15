import { expect, test } from "bun:test"
import { XingchiPlugin } from "../index.mjs"
import { inspectStreamTurnLimit } from "../stream-limits.mjs"

const url = "https://api.xingchiapi.com/v1/responses"
const created = 'event: response.created\ndata: {"type":"response.created","response":{"output":[]}}\n\n'
const failed = 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"type":"upstream_error","message":"Upstream access forbidden"}}}\n\n'
const done = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n'
const sse = text => new Response(text, { headers: { "content-type": "text/event-stream" } })

async function run(options, transport, check) {
  const originalFetch = globalThis.fetch
  const originalTimeout = globalThis.setTimeout
  // 只缩短本功能的 2/5/10 秒退避；流式预读的原有计时不变。
  globalThis.setTimeout = (fn, ms, ...args) => originalTimeout(fn, [2000, 5000, 10000].includes(ms) ? 1 : ms, ...args)
  let calls = 0
  const sent = []
  globalThis.fetch = async (input, init) => {
    calls++
    sent.push(JSON.parse(String(init.body)))
    return transport(calls, input, init)
  }
  try {
    const plugin = await XingchiPlugin({ client: {} }, { historyPacking: false, ...options })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-test-recovery" }))
    const send = (extra = {}, init = {}) => loader.fetch(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: [{ role: "user", content: "task" }], stream: true, ...extra }), ...init })
    await check({ send, calls: () => calls, sent })
  } finally {
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalTimeout
  }
}

test("默认关闭：原始 SSE 故障逐字转发，只请求一次", async () => {
  await run({}, () => sse(created + failed), async ({ send, calls }) => {
    expect(await (await send()).text()).toBe(created + failed)
    expect(calls()).toBe(1)
  })
})

test("默认关闭时，上游路由死循环也会立即重试并恢复正常", async () => {
  await run({}, n => n < 3
    ? Response.json({ error: {
        type: "upstream_error",
        message: "loop detected: request looped back from upstream ext-channel#26",
      } }, { status: 400 })
    : Response.json({ status: "completed", output: [] }), async ({ send, calls }) => {
    expect((await send()).status).toBe(200)
    expect(calls()).toBe(3)
  })
})

test("显式开启：开头失败恢复，但不增加用户消息或改变请求体", async () => {
  await run({ upstreamRecovery: true }, n => sse(n === 1 ? created + failed : done), async ({ send, calls, sent }) => {
    expect(await (await send()).text()).toBe(done)
    expect(calls()).toBe(2)
    expect(sent[0]).toEqual(sent[1])
    expect(sent[1].input).toEqual([{ role: "user", content: "task" }])
  })
})

test("持续临时错误最多三次请求，最终错误与状态不丢失", async () => {
  await run({ upstreamRecovery: true }, n => Response.json({ error: { type: "upstream_error", message: `temporary ${n}` } }, { status: 503 }), async ({ send, calls }) => {
    const response = await send()
    expect(response.status).toBe(503)
    expect((await response.json()).error.message).toBe("temporary 3")
    expect(calls()).toBe(3)
  })
})

test("loop detected 立即重试两次，不在插件里无限循环", async () => {
  await run({ upstreamRecovery: true }, () => Response.json({ error: { type: "upstream_error", message: "loop detected: request looped back" } }, { status: 502 }), async ({ send, calls }) => {
    expect((await (await send()).json()).error.message).toContain("loop detected")
    expect(calls()).toBe(3)
  })
})

test("正文、推理或工具调用出现后绝不重放", async () => {
  for (const output of [
    { type: "response.output_text.delta", delta: "partial" },
    { type: "response.reasoning_summary_text.delta", delta: "thinking" },
    { type: "response.output_item.added", item: { type: "function_call", call_id: "call1", name: "write", arguments: "{}" } },
  ]) {
    const raw = created + `data: ${JSON.stringify(output)}\n\n` + failed
    await run({ upstreamRecovery: true }, () => sse(raw), async ({ send, calls }) => {
      expect(await (await send()).text()).toBe(raw)
      expect(calls()).toBe(1)
    })
  }
})

test("已完成响应、鉴权/额度/上下文错误、Retry-After 过长不重试", async () => {
  for (const [status, payload, headers] of [
    [200, { status: "completed", output: [] }, {}],
    [401, { error: { message: "unauthorized" } }, {}],
    [503, { error: { type: "upstream_error", message: "insufficient_quota" } }, {}],
    [503, { error: { message: "context_length_exceeded" } }, {}],
    [429, { error: { message: "rate limited" } }, { "retry-after": "60" }],
  ]) {
    await run({ upstreamRecovery: true }, () => Response.json(payload, { status, headers }), async ({ send, calls }) => {
      expect((await send()).status).toBe(status)
      expect(calls()).toBe(1)
    })
  }
})

test("包装成 503 的分组权限、专属余额和模型缺失错误不重试", async () => {
  for (const message of [
    "API Key is not assigned to any group and cannot be used",
    "insufficient dedicated balance for this group",
    "model_not_found",
    "MODEL_NOT_SUPPORTED_BY_GROUP",
    "The model gpt-6.3-astra is not available",
    "model is unavailable",
  ]) {
    await run({ upstreamRecovery: true }, () => Response.json({ error: {
      type: "upstream_error", message,
    } }, { status: 503 }), async ({ send, calls }) => {
      const result = await send()
      expect(result.status).toBe(503)
      expect(calls()).toBe(1)
    })
  }
})

test("服务端工具、Claude 请求跳过故障恢复", async () => {
  for (const extra of [{ tools: [{ type: "web_search" }] }, { model: "claude-opus-5-5" }]) {
    await run({ upstreamRecovery: true }, () => Response.json({ error: { message: "temporary upstream error" } }, { status: 503 }), async ({ send, calls }) => {
      expect((await send(extra)).status).toBe(503)
      expect(calls()).toBe(1)
    })
  }
})

test("用户取消不产生恢复请求", async () => {
  const controller = new AbortController()
  await run({ upstreamRecovery: true }, () => {
    controller.abort(new DOMException("manual stop", "AbortError"))
    return sse(created + failed)
  }, async ({ send, calls }) => {
    await expect(send({}, { signal: controller.signal })).rejects.toThrow("manual stop")
    expect(calls()).toBe(1)
  })
})

test("非标准 error 事件只在显式恢复模式提取，不匹配正文内错误", async () => {
  for (const payload of [
    { type: "response.error", error: "Upstream access forbidden" },
    { error: { type: "upstream_error", message: "temporary" } },
    { type: "upstream_error", message: "temporary" },
    { code: "upstream_error", message: "temporary" },
  ]) {
    const raw = `data: ${JSON.stringify(payload)}\n\n`
    const inspected = await inspectStreamTurnLimit(sse(raw), undefined, { recovery: true })
    expect(inspected.failure?.message).toBeDefined()
    expect(await inspected.response.text()).toBe(raw)
  }
})

test("明确的空 message/part 后失败仍可恢复，关闭选项则原样转发", async () => {
  const empty = 'data: {"type":"response.output_item.added","item":{"type":"message","content":[]}}\n\n' +
    'data: {"type":"response.content_part.added","part":{"type":"output_text","text":""}}\n\n'
  for (const upstreamRecovery of [false, true]) {
    await run({ upstreamRecovery }, n => sse(n === 1 ? created + empty + failed : done), async ({ send, calls }) => {
      expect(await (await send()).text()).toBe(upstreamRecovery ? done : created + empty + failed)
      expect(calls()).toBe(upstreamRecovery ? 2 : 1)
    })
  }
})

test("非空 part、未知条目和错误文本正文绝不被当成可恢复空壳", async () => {
  for (const output of [
    { type: "response.content_part.added", part: { type: "output_text", text: "already written" } },
    { type: "response.output_item.added", item: { type: "custom_tool_call", input: "side effect" } },
    { type: "response.output_item.added", item: { type: "message" } },
    { type: "response.output_text.delta", delta: '{"error":{"type":"upstream_error"}}' },
  ]) {
    const raw = created + `data: ${JSON.stringify(output)}\n\n` + failed
    await run({ upstreamRecovery: true }, () => sse(raw), async ({ send, calls }) => {
      expect(await (await send()).text()).toBe(raw)
      expect(calls()).toBe(1)
    })
  }
})

test("HTTP 200 JSON 的临时故障、顶层错误码与 502 HTML 可恢复", async () => {
  for (const makeError of [
    () => Response.json({ error: "Upstream access forbidden" }),
    () => Response.json({ code: "upstream_error", message: "Upstream request failed" }),
    () => new Response("<html>Bad Gateway</html>", { status: 502 }),
  ]) {
    await run({ upstreamRecovery: true }, n => n === 1 ? makeError() : Response.json({ status: "completed", output: [] }), async ({ send, calls }) => {
      expect((await (await send()).json()).status).toBe("completed")
      expect(calls()).toBe(2)
    })
  }
})

test("HTTP JSON 已有工具输出和顶层永久错误不重试", async () => {
  for (const payload of [
    { error: { type: "upstream_error", message: "temporary" }, output: [{ type: "function_call", call_id: "written" }] },
    { type: "upstream_error", code: "insufficient_quota", message: "balance exhausted" },
    { code: "invalid_api_key", message: "temporary upstream failure" },
  ]) {
    await run({ upstreamRecovery: true }, () => Response.json(payload, { status: 503 }), async ({ send, calls }) => {
      expect(await (await send()).json()).toEqual(payload)
      expect(calls()).toBe(1)
    })
  }
})

test("fetch 建连故障以及 SSE 预读建连故障可恢复", async () => {
  for (const stream of [false, true]) {
    await run({ upstreamRecovery: true }, n => {
      if (n > 1) return sse(done)
      const error = Object.assign(new TypeError("connection reset"), { cause: { code: "ECONNRESET" } })
      if (!stream) throw error
      return new Response(new ReadableStream({ start(controller) { controller.error(error) } }),
        { headers: { "content-type": "text/event-stream" } })
    }, async ({ send, calls }) => {
      expect(await (await send()).text()).toBe(done)
      expect(calls()).toBe(2)
    })
  }
})

test("非标准失败帧附带顶层输出时也不重试", async () => {
  for (const output of [
    { output: [{ type: "function_call", call_id: "written" }] },
    { output_text: "partial" },
    { choices: [{ message: { content: "partial" } }] },
  ]) {
    const raw = `data: ${JSON.stringify({ type: "response.failed", error: { type: "upstream_error" }, ...output })}\n\n`
    await run({ upstreamRecovery: true }, () => sse(raw), async ({ send, calls }) => {
      expect(await (await send()).text()).toBe(raw)
      expect(calls()).toBe(1)
    })
  }
})

test("进入输出或越过预读窗口后的错误不重试，晚到错误保持原文", async () => {
  const encoder = new TextEncoder()
  let controller
  await run({ upstreamRecovery: true }, () => new Response(new ReadableStream({ start(c) {
    controller = c
    c.enqueue(encoder.encode(created))
  } }), { headers: { "content-type": "text/event-stream" } }), async ({ send, calls }) => {
    const response = await send()
    controller.enqueue(encoder.encode(failed))
    controller.close()
    expect(await response.text()).toBe(created + failed)
    expect(calls()).toBe(1)
  })
})

test("退避期间手动停止立即终止，不发下一次请求", async () => {
  const controller = new AbortController()
  await run({ upstreamRecovery: true }, () => {
    queueMicrotask(() => controller.abort(new DOMException("stop in backoff", "AbortError")))
    return Response.json({ error: { type: "upstream_error" } }, { status: 503 })
  }, async ({ send, calls }) => {
    await expect(send({}, { signal: controller.signal })).rejects.toThrow("stop in backoff")
    expect(calls()).toBe(1)
  })
})

test("混合临时错误和 loop 各自计数，不嵌套放大", async () => {
  await run({ upstreamRecovery: true }, n => Response.json({ error: {
    type: "upstream_error", message: n === 1 ? "temporary" : "loop detected: request looped back",
  } }, { status: 502 }), async ({ send, calls }) => {
    expect((await (await send()).json()).error.message).toContain("loop detected")
    expect(calls()).toBe(4)
  })
})
