import { expect, test } from "bun:test"
import { XingchiPlugin, _internal } from "../index.mjs"
import { SITES } from "../sites.mjs"

const { pickUserAgent, DEFAULT_UA, CODEX_UA, UA_PRESETS } = _internal
const json = data => Response.json({ code: 0, data })

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

test("旧版 OpenCode UA 被默认身份替换，显式覆盖保持不变", () => {
  expect(pickUserAgent("opencode/1.19.6")).toBe(DEFAULT_UA)
  expect(pickUserAgent("OPENCODE/2.0.3")).toBe(DEFAULT_UA)
  expect(pickUserAgent("opencode/2.3.99")).toBe(DEFAULT_UA)
  expect(pickUserAgent("opencode/2.4.0")).toBe("opencode/2.4.0")
  expect(pickUserAgent("claude-cli/2.0.0")).toBe("claude-cli/2.0.0")
  expect(pickUserAgent("opencode/1.19.6", "opencode/1.19.6")).toBe("opencode/1.19.6")
  expect(UA_PRESETS.codex).toBe(CODEX_UA)
})

test("单个主 key 的模型清单只采用上游明确给出的 token 限制", async () => {
  await withFetch(async (url) => {
    if (String(url).endsWith("/models")) {
      return Response.json({
        data: [
          { id: "vendor-token-model", limit: { context: 200000, input: 190000, output: 16000 }, max_tokens: 4096 },
          { id: "vendor-max-tokens", max_tokens: 8192 },
        ],
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await XingchiPlugin({}, { toolProbe: false })
    const models = await plugin.provider.models({ models: {} }, {
      auth: { type: "api", key: "limit-fixture-key" },
    })
    expect(models["vendor-token-model"].limit).toEqual({ context: 200000, input: 190000, output: 16000 })
    expect(models["vendor-max-tokens"].limit).toBeUndefined()
  })
})

test("主 key 从面板消失时标记失效，保留分组 key 并拒绝回落主 key", async () => {
  const saves = []
  const calls = []
  await withFetch(async (url, init = {}) => {
    const path = new URL(String(url)).pathname
    calls.push([init.method ?? "GET", path, new Headers(init.headers).get("authorization")])
    if (path.endsWith("/groups/available")) return json([{ id: 3 }, { id: 4 }])
    if (path.endsWith("/keys")) return json({
      items: [{ id: 1, group_id: 3, key: "sk-live", status: "active", name: "g3" }],
    })
    if (path.endsWith("/models")) {
      return Response.json({ data: [{ id: "live-model", limit: { context: 200000, output: 16000 } }] })
    }
    if (path.endsWith("/responses")) return Response.json({ output: [] })
    if (path.endsWith("/usage")) return new Response(null, { status: 401 })
    if (path.endsWith("/usage/dashboard/stats")) {
      return json({ total_actual_cost: 2, today_actual_cost: 1, today_requests: 1, today_tokens: 10 })
    }
    if (path.endsWith("/user/profile")) return json({ balance: 10 })
    if (path.endsWith("/user/checkin")) {
      return json({ enabled: true, claimed_today: true, total_count: 1 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await XingchiPlugin(
      { client: { auth: { set: async value => saves.push(value) } } },
      { toolProbe: false },
    )
    const auth = {
      type: "api",
      key: "sk-dead",
      metadata: { accessToken: "jwt", groupKeys: { 3: "sk-live", 4: "sk-dead" } },
    }
    const models = await plugin.provider.models({ models: {} }, { auth })
    expect(models["live-model"]).toBeDefined()
    expect(models["live-model"].limit).toEqual({ context: 200000, output: 16000 })
    const saved = saves.at(-1).body
    expect(saved.metadata.primaryKeyInvalid).toBe(true)
    expect(saved.metadata.groupKeys).toEqual({ 3: "sk-live" })
    expect(saved.metadata.modelGroups).toEqual({ "live-model": 3 })

    const loader = await plugin.auth.loader(async () => saved)
    const mapped = await loader.fetch(`${SITES.xingchi.baseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "live-model", input: "hi" }),
    })
    expect(mapped.status).toBe(200)

    const unmapped = await loader.fetch(`${SITES.xingchi.baseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "unmapped-model", input: "hi" }),
    })
    expect(unmapped.status).toBe(503)
    expect(unmapped.headers.get("X-Magpie-Sign-In")).toBe("kept")
    expect((await unmapped.json()).error.code).toBe("primary_key_unavailable")

    const before = calls.length
    const usage = await plugin.auth.usage(async () => saved)
    expect(usage.signIn).toBe("kept")
    expect(usage.balance).toBe("10.00 USD")
    expect(usage.windows.some(item => item.name === "主 API key")).toBe(true)
    expect(usage.windows.find(item => item.name === "额度")?.limit).toBe(12)
    // 主 key 失效时 usage 改试分组 key（且绝不回落已吊销的主 key）。
    const usageCalls = calls.slice(before).filter(([, path]) => path.endsWith("/usage"))
    expect(usageCalls.length).toBeGreaterThan(0)
    expect(usageCalls.every(([, , auth]) => auth === "Bearer sk-live")).toBe(true)
  })
})

test("主 key 与分组 key 均消失时清空路由，usage 仍读面板并用 expired 标记登录失效", async () => {
  const saves = []
  const calls = []
  await withFetch(async (url, init = {}) => {
    const path = new URL(String(url)).pathname
    calls.push([init.method ?? "GET", path])
    if (path.endsWith("/groups/available")) return json([])
    if (path.endsWith("/keys")) return json({ items: [] })
    if (path.endsWith("/usage/dashboard/stats")) {
      return json({ total_actual_cost: 2, today_actual_cost: 1, today_requests: 1, today_tokens: 10 })
    }
    if (path.endsWith("/user/profile")) return json({ balance: 10 })
    if (path.endsWith("/user/checkin")) {
      return json({ enabled: true, claimed_today: true, total_count: 1 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await XingchiPlugin(
      { client: { auth: { set: async value => saves.push(value) } } },
      { toolProbe: false },
    )
    const auth = {
      type: "api",
      key: "sk-all-gone",
      metadata: { accessToken: "jwt", groupKeys: { 3: "sk-old-group" }, modelGroups: { "old-model": 3 } },
    }
    const models = await plugin.provider.models({ models: { "old-model": { id: "old-model" } } }, { auth })
    expect(models).toEqual({})
    const saved = saves.at(-1).body
    expect(saved.metadata.primaryKeyInvalid).toBe(true)
    expect(saved.metadata.groupKeys).toEqual({})
    expect(saved.metadata.modelGroups).toEqual({})

    const usage = await plugin.auth.usage(async () => saved)
    expect(usage.signIn).toBe("expired")
    expect(usage.balance).toBe("10.00 USD")
    expect(usage.windows.some(item => item.name === "主 API key")).toBe(true)
    expect(usage.windows.find(item => item.name === "额度")?.display).toContain("2.00 / 12.00 USD")
    expect(calls.some(([, path]) => path.endsWith("/usage"))).toBe(false)

    const loader = await plugin.auth.loader(async () => saved)
    const refused = await loader.fetch(`${SITES.xingchi.baseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "old-model", input: "hi" }),
    })
    expect(refused.status).toBe(503)
    expect(refused.headers.get("X-Magpie-Sign-In")).toBe("expired")
  })
})

test("分组清单临时失败时保留已有路由，不回落到主 key", async () => {
  const saves = []
  let primaryModelRequests = 0
  await withFetch(async (url) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith("/groups/available")) return new Response(null, { status: 503 })
    if (path.endsWith("/keys")) return json({ items: [{ id: 1, group_id: 3, key: "sk-live", status: "active" }] })
    if (path.endsWith("/models")) { primaryModelRequests++; return Response.json({ data: [] }) }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await XingchiPlugin(
      { client: { auth: { set: async value => saves.push(value) } } },
      { toolProbe: false },
    )
    const auth = {
      type: "api",
      key: "sk-primary",
      metadata: {
        accessToken: "jwt", primaryGroup: 3, groupKeys: { 3: "sk-live" },
        modelGroups: { "old-model": 3 }, primaryKeyInvalid: false,
      },
    }
    const models = await plugin.provider.models({ models: { "old-model": { id: "old-model" } } }, { auth })
    expect(models["old-model"]).toBeDefined()
    expect(primaryModelRequests).toBe(0)
    const saved = saves.at(-1).body
    expect(saved.metadata.primaryKeyInvalid).toBe(true)
    expect(saved.metadata.groupKeys).toEqual({ 3: "sk-live" })
    expect(saved.metadata.modelGroups).toEqual({ "old-model": 3 })

    const seen = []
    await withFetch(async (url, init = {}) => {
      if (String(url).endsWith("/responses")) {
        seen.push(new Headers(init.headers).get("authorization"))
        return Response.json({ output: [] })
      }
      throw new Error(`Unexpected request: ${url}`)
    }, async () => {
      const loader = await plugin.auth.loader(async () => saved)
      const response = await loader.fetch(`${SITES.xingchi.baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "old-model", input: "hi" }),
      })
      expect(response.status).toBe(200)
    })
    expect(seen).toEqual(["Bearer sk-live"])
  })
})

test("主 key 401 时 usage 改试分组 key 并读到网关余额", async () => {
  const seen = []
  await withFetch(async (url, init = {}) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith("/usage")) {
      const auth = new Headers(init.headers).get("authorization")
      seen.push(auth)
      if (auth === "Bearer sk-dead") return new Response(null, { status: 401 })
      return Response.json({
        balance: 100, remaining: 100, mode: "unrestricted",
        usage: { total: { actual_cost: 10 }, today: {} },
      })
    }
    if (path.endsWith("/usage/dashboard/stats")) {
      return json({ total_actual_cost: 2, today_actual_cost: 1, today_requests: 1, today_tokens: 10 })
    }
    if (path.endsWith("/user/profile")) return json({ balance: 10 })
    if (path.endsWith("/user/checkin")) {
      return json({ enabled: true, claimed_today: true, total_count: 1 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await XingchiPlugin({}, { toolProbe: false })
    const auth = {
      type: "api",
      key: "sk-dead",
      metadata: { accessToken: "jwt", groupKeys: { 3: "sk-group" } },
    }
    const usage = await plugin.auth.usage(async () => auth)
    expect(seen).toEqual(["Bearer sk-dead", "Bearer sk-group"])
    expect(usage.balance).toBe("100.00 USD")
  })
})
