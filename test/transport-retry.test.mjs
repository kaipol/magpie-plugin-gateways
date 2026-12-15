// 宿主把连接级失败折成一句 reqwest 措辞回给插件；这类失败发生在响应头之前，
// 客户端一个字节都没收到，默认重发一次。移植自 PR #12 的 743da22。
import { expect, test } from "bun:test"
import { XingchiPlugin } from "../index.mjs"

const url = "https://api.xingchiapi.com/v1/responses"
const body = JSON.stringify({ model: "gpt-6.3-astra", input: "ping", max_output_tokens: 16 })

async function loader(options = {}) {
  const plugin = await XingchiPlugin({ client: {} }, options)
  return plugin.auth.loader(async () => ({ type: "api", key: "fixture-key" }))
}

function send(client, extra = {}) {
  return client.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    ...extra,
  })
}

function resetError(code) {
  const error = new TypeError("fetch failed")
  error.code = code
  return error
}

function hostWordingError() {
  return new Error(
    "error sending request for url (https://api.xingchiapi.com/v1/responses): " +
    "client error (SendRequest): connection error: connection reset by peer",
  )
}

async function withFetch(transport, check) {
  const original = globalThis.fetch
  globalThis.fetch = transport
  try { await check() } finally { globalThis.fetch = original }
}

test("宿主的 reqwest 措辞被视为连接级失败并重发一次", async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    if (calls === 1) throw hostWordingError()
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const response = await send(await loader())
    expect(response.status).toBe(200)
    expect(calls).toBe(2)
  })
})

test("Bun 原生 ECONNRESET 同样重发一次", async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    if (calls === 1) throw resetError("ECONNRESET")
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    expect((await send(await loader())).status).toBe(200)
    expect(calls).toBe(2)
  })
})

test("连续两次连接级失败只补一次，随后抛出原错误", async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    throw hostWordingError()
  }, async () => {
    // 恢复重试的时间退避真实执行，这里只关心次数与是否抛出。
    const failed = await send(await loader()).then(() => null, error => error)
    expect(failed).toBeTruthy()
    expect(calls).toBe(2)
  })
})

test("客户端取消不重发", async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    const error = new Error("The operation was aborted.")
    error.name = "AbortError"
    throw error
  }, async () => {
    const failed = await send(await loader()).then(() => null, error => error)
    expect(failed?.name).toBe("AbortError")
    expect(calls).toBe(1)
  })
})

test("非连接级失败不重发", async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    const error = new Error("boom")
    error.code = "ERR_INVALID_ARG_TYPE"
    throw error
  }, async () => {
    const failed = await send(await loader()).then(() => null, error => error)
    expect(failed?.message).toBe("boom")
    expect(calls).toBe(1)
  })
})

test("带内置服务端工具的请求不重发", async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    throw hostWordingError()
  }, async () => {
    const client = await loader()
    const failed = await client.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.3-astra",
        input: "ping",
        tools: [{ type: "web_search" }],
      }),
    }).then(() => null, error => error)
    expect(failed).toBeTruthy()
    expect(calls).toBe(1)
  })
})

test("网关统一的中文客户端拒绝仍会换身份重试一次", async () => {
  const seen = []
  await withFetch(async (_url, init) => {
    seen.push(new Headers(init.headers).get("user-agent"))
    return Response.json({
      error: { message: "本站 OpenAI 模型仅支持最新交互式官方编程客户端使用…" },
    }, { status: 403 })
  }, async () => {
    const client = await loader({ userAgent: "codex_cli_rs/0.177.4" })
    const response = await send(client, {
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "ping", max_output_tokens: 16 }),
    })
    expect(response.status).toBe(403)
    expect(seen).toHaveLength(2)
    expect(seen[1]).not.toBe("codex_cli_rs/0.177.4")
  })
})
