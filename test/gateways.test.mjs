import { expect, test } from "bun:test"
import {
  NewapiPlugin,
  Sub2apiPlugin,
  NewapiSite1,
  NewapiSite2,
  NewapiSite3,
  Sub2apiSite1,
  _internal,
} from "../index.mjs"
import { _internal as gatewayInternal } from "../gateways.mjs"

const BASE = "https://relay.example.test"
const KEY = "sk-relay-key-1234"

async function withFetch(fetch, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetch
  try { await run() } finally { globalThis.fetch = original }
}

function store(initial) {
  let current = initial
  return {
    client: { auth: { set: async ({ body }) => { current = body } } },
    getAuth: async () => current,
    peek: () => current,
  }
}

const json = (data, init) => Response.json(data, init)

test("root/checkURL/slug 与模型过滤辅助", () => {
  const { root, checkURL, slug, modelAllowed, npmOf } = gatewayInternal
  expect(root("https://api.example.com/v1/")).toBe("https://api.example.com")
  expect(root("https://api.example.com///")).toBe("https://api.example.com")
  expect(checkURL("ftp://x")).toContain("https://")
  expect(checkURL("nonsense")).toContain("https://api.example.com")
  expect(checkURL("https://api.example.com")).toBeUndefined()
  expect(slug("https://api.example.com:8443/v1")).toBe("api-example-com")
  expect(modelAllowed("gpt-6.1-sol", ["gpt-*"], [])).toBe(true)
  expect(modelAllowed("claude-opus-5", ["gpt-*"], [])).toBe(false)
  expect(modelAllowed("claude-opus-5", [], ["claude-*"])).toBe(false)
  expect(modelAllowed("claude-opus-5", ["/^claude-/"], [])).toBe(true)
  expect(npmOf("claude-opus-5")).toBe("@ai-sdk/anthropic")
  expect(npmOf("gpt-6.1-sol")).toBe("@ai-sdk/openai")
  expect(npmOf("deepseek-chat")).toBe("@ai-sdk/openai-compatible")
})

test("sites 配置解析 id/名称/地址/模型过滤", () => {
  const { sitesOf } = gatewayInternal
  const sites = sitesOf({
    sites: [
      { url: "https://api.one.example/v1/", name: "One" },
      { id: "two", url: "https://two.example", models: ["gpt-*"] },
      { id: "Bad Id", url: "https://bad.example" },
      { id: "two", url: "https://dup.example" },
      { id: "no-url" },
    ],
  }, false)
  expect(sites.map((s) => s.id)).toEqual(["api-one-example", "two", "no-url"])
  expect(sites[0].base).toBe("https://api.one.example")
  expect(sites[1].models).toEqual(["gpt-*"])
})

test("NewAPI 登录校验 API key 与访问令牌并保存账号元数据", async () => {
  const seen = []
  await withFetch(async (url, init = {}) => {
    const target = new URL(String(url))
    seen.push(`${init.method ?? "GET"} ${target.pathname}`)
    if (target.pathname === "/v1/models") {
      return json({ data: [{ id: "gpt-6.1-sol" }, { id: "claude-opus-5" }] })
    }
    if (target.pathname === "/api/user/self") {
      return json({ success: true, data: { username: "ada", email: "ada@example.test", quota: 6200000, used_quota: 1000000 } })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const s = store()
    const plugin = await NewapiPlugin(s, {})
    const method = plugin.auth.methods[0]
    expect(method.prompts.map((p) => p.key)).toEqual(["baseURL", "apiKey", "accessToken", "userId"])
    const auth = await method.authorize({ baseURL: BASE + "/v1/", apiKey: KEY, accessToken: "dash-token", userId: "42" })
    const result = await auth.callback()
    expect(result.type).toBe("success")
    expect(result.key).toBe(KEY)
    expect(result.accountId).toBe("ada@example.test")
    expect(result.metadata).toMatchObject({ baseURL: BASE, balanceToken: "dash-token", userId: "42" })
    expect(seen).toEqual(["GET /v1/models", "GET /api/user/self"])
  })
})

test("NewAPI 站点 slot 使用固定站点地址并跳过 baseURL 提问", async () => {
  const options = { sites: [{ id: "relay-a", name: "Relay A", url: BASE }] }
  const first = await NewapiSite1(store(), options)
  expect(first.auth.provider).toBe("relay-a")
  expect(first.auth.methods[0].prompts.map((p) => p.key)).toEqual(["apiKey", "accessToken", "userId"])
  const second = await NewapiSite2(store(), options)
  expect(second.auth.provider).toBe("relay-a")
  const unconfigured = await NewapiSite1(store(), { sites: [] })
  expect(unconfigured.auth.provider).toBe("newapi")
})

test("Sub2API 站点 slot 按 kind 归类，NewAPI slot 不误取 Sub2API 站点", async () => {
  const options = {
    sites: [
      { id: "s2a", kind: "sub2api", name: "S2A", url: BASE },
    ],
  }
  const sub = await Sub2apiSite1(store(), options)
  expect(sub.auth.provider).toBe("s2a")
  expect(sub.auth.methods[0].prompts.map((p) => p.key)).toEqual(["apiKey"])
  const newapi = await NewapiSite1(store(), options)
  expect(newapi.auth.provider).toBe("newapi")
  // 未知 kind（包括已移除的 openai）不会生成 provider
  expect(gatewayInternal.sitesOf({
    sites: [{ id: "oai", kind: "openai", url: "https://o.example" }],
  }, false, "newapi")).toEqual([])
})

test("sites 按 kind 与 per-kind 数组归类：不同地址分开，同址合并为一个 provider", () => {
  const { sitesOf } = gatewayInternal
  const options = {
    sites: [
      { id: "relay-a", url: "https://a.example", kind: "newapi" },
      { id: "relay-s", url: "https://s.example", kind: "sub2api" },
    ],
    sub2apiSites: [{ url: "https://s2.example" }],
  }
  expect(sitesOf(options, false, "newapi").map((s) => s.id)).toEqual(["relay-a"])
  expect(sitesOf(options, false, "sub2api").map((s) => s.id)).toEqual(["s2-example", "relay-s"])

  // 同一地址的多个条目只算一个 provider（多账号在同一 provider 下登录）
  const dup = sitesOf({
    sites: [
      { url: "https://same.example" },
      { url: "https://same.example" },
      { id: "same-2", url: "https://same.example" },
      { url: "https://other.example" },
    ],
  }, false, "newapi")
  expect(dup.map((s) => s.id)).toEqual(["same-example", "other-example"])
})

test("NewAPI 模型清单读取 /v1/models 并采用上游限制与推理档位", async () => {
  await withFetch(async (url) => {
    if (String(url) === `${BASE}/v1/models`) {
      return json({
        data: [
          {
            id: "gpt-6.1-sol",
            limit: { context: 200000, output: 16000 },
            reasoning_options: [{ type: "effort", values: ["low", "high"] }],
          },
          { id: "vendor-model", limit: { context: 64000, output: 8192 } },
          { id: "embed-model", endpoints: ["embedding"] },
          { id: "claude-opus-5", max_input_tokens: 180000 },
        ],
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await NewapiPlugin(store(), {})
    const models = await plugin.provider.models({ models: {} }, {
      auth: { type: "api", key: KEY, metadata: { baseURL: BASE } },
    })
    expect(Object.keys(models).sort()).toEqual(["claude-opus-5", "gpt-6.1-sol", "vendor-model"])
    expect(models["gpt-6.1-sol"].limit).toEqual({ context: 200000, output: 16000 })
    expect(models["gpt-6.1-sol"].reasoning).toBe(true)
    expect(models["gpt-6.1-sol"].capabilities.reasoning).toBe(true)
    expect(Object.keys(models["gpt-6.1-sol"].variants)).toEqual(["low", "high"])
    expect(models["gpt-6.1-sol"].api).toEqual({ id: "gpt-6.1-sol", url: BASE + "/v1", npm: "@ai-sdk/openai" })
    expect(models["gpt-6.1-sol"].providerID).toBe("newapi")
    expect(models["vendor-model"].limit).toEqual({ context: 64000, output: 8192 })
    expect(models["vendor-model"].reasoning).toBe(false)
    expect(models["claude-opus-5"].api.npm).toBe("@ai-sdk/anthropic")
    expect(models["claude-opus-5"].limit).toEqual({ input: 180000 })
  })
})

test("NewAPI 模型过滤站点 allow/deny 列表", async () => {
  await withFetch(async () => json({ data: [{ id: "gpt-6.1-sol" }, { id: "claude-opus-5" }] }), async () => {
    const plugin = await NewapiSite1(store(), {
      sites: [{ id: "relay-a", url: BASE, models: ["gpt-*"], exclude: ["gpt-5-*"] }],
    })
    const models = await plugin.provider.models({ models: {} }, {
      auth: { type: "api", key: KEY, metadata: { baseURL: BASE } },
    })
    expect(Object.keys(models)).toEqual(["gpt-6.1-sol"])
  })
})

test("NewAPI 登录只填 API key 时不请求面板", async () => {
  const seen = []
  await withFetch(async (url) => {
    const target = new URL(String(url))
    seen.push(target.pathname)
    if (target.pathname === "/v1/models") return json({ data: [{ id: "m" }] })
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await NewapiPlugin(store(), {})
    const method = plugin.auth.methods[0]
    const auth = await method.authorize({ baseURL: BASE, apiKey: KEY })
    const result = await auth.callback()
    expect(result.type).toBe("success")
    expect(result.metadata.balanceToken).toBeUndefined()
    expect(seen).toEqual(["/v1/models"])
  })
})

test("NewAPI usage 读取余额、订阅与签到状态，无访问令牌只返回空窗口", async () => {
  await withFetch(async (url) => {
    const target = new URL(String(url))
    if (target.pathname === "/api/status") {
      return json({ success: true, data: { quota_per_unit: 500000, custom_currency_symbol: "¤" } })
    }
    if (target.pathname === "/api/user/self") {
      return json({ success: true, data: { username: "ada", quota: 6200000, used_quota: 1000000, group: "default" } })
    }
    if (target.pathname === "/api/subscription/self") {
      return json({
        success: true,
        data: {
          subscriptions: [{
            subscription: {
              status: "active",
              plan_id: 7,
              amount_total: 20,
              amount_used: 5,
              end_time: Math.floor(Date.now() / 1000) + 86400,
            },
          }],
        },
      })
    }
    if (target.pathname === "/api/subscription/plans") {
      return json({ success: true, data: [{ id: 7, title: "Pro Plan" }] })
    }
    if (target.pathname === "/api/user/checkin") {
      return json({ success: true, data: { enabled: true, checked_in_today: false, today_reward: 3, consecutive_days: 2 } })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await NewapiPlugin(store(), {})
    const auth = { type: "api", key: KEY, metadata: { baseURL: BASE, balanceToken: "dash-token", userId: "42" } }
    const usage = await plugin.auth.usage(async () => auth)
    expect(usage.user).toBe("ada")
    expect(usage.balance).toBe("$12.40")
    expect(usage.plan).toBe("Pro Plan")
    expect(usage.windows.find((w) => w.name === "Pro Plan")?.display).toBe("$5.00 / $20.00")
    expect(usage.windows.find((w) => w.name === "额度")?.limit).toBe(14.4)
    expect(usage.windows.find((w) => w.name === "每日签到")?.display).toContain("今日可签到")
    expect(usage.windows.find((w) => w.name === "每日签到")?.display).toContain("3")
    expect(usage.windows.find((w) => w.name === "每日签到")?.aside).toBe(true)

    const noToken = await plugin.auth.usage(async () => ({
      type: "api", key: KEY, metadata: { baseURL: BASE },
    }))
    expect(noToken.windows).toEqual([])
    expect(noToken.error).toBeUndefined()
  })
})

test("NewAPI checkin 读取状态、提交签到并回报奖励", async () => {
  const calls = []
  let claimed = false
  await withFetch(async (url, init = {}) => {
    const target = new URL(String(url))
    calls.push(`${init.method ?? "GET"} ${target.pathname}${target.search}`)
    if (target.pathname !== "/api/user/checkin") throw new Error(`Unexpected request: ${url}`)
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer dash-token")
    expect(new Headers(init.headers).get("new-api-user")).toBe("42")
    if (init.method === "POST") {
      claimed = true
      return json({ success: true, data: { quota_awarded: 2 } })
    }
    return json({
      success: true,
      data: {
        enabled: true,
        checked_in_today: claimed,
        stats: { checked_in_today: claimed, records: [] },
      },
    })
  }, async () => {
    const plugin = await NewapiPlugin(store(), {})
    const auth = { type: "api", key: KEY, metadata: { baseURL: BASE, balanceToken: "dash-token", userId: "42" } }
    const result = await plugin.auth.checkin(async () => auth)
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(2)
    expect(result.until).toBeTruthy()
    expect(calls.map((c) => c.split(" ")[0])).toEqual(["GET", "POST"])
    expect(calls[0]).toMatch(/^GET \/api\/user\/checkin\?month=\d{4}-\d{2}$/)
    const again = await plugin.auth.checkin(async () => auth)
    expect(again.outcome).toBe("done")
  })
})

test("NewAPI checkin 无访问令牌时返回 ineligible", async () => {
  const plugin = await NewapiPlugin(store(), {})
  const auth = { type: "api", key: KEY, metadata: { baseURL: BASE } }
  const result = await plugin.auth.checkin(async () => auth)
  expect(result.outcome).toBe("ineligible")
})

test("Sub2API usage 映射配额限制、订阅与钱包余额", async () => {
  const { sub2apiFromUsage } = gatewayInternal
  const limited = sub2apiFromUsage({
    mode: "quota_limited",
    quota: { used: 10, limit: 100 },
    rate_limits: [{ window: "5h", used: 2, limit: 10, reset_at: "2026-12-23T12:00:00Z" }],
    status: "quota_exhausted",
  })
  expect(limited.plan).toBe("API key limits")
  expect(limited.error).toBe("密钥额度已用尽")
  expect(limited.windows.find((w) => w.name === "Key quota")?.display).toBe("$10.00 / $100.00")
  expect(limited.windows.find((w) => w.name === "5 hours")?.span).toBe(5 * 60 * 60 * 1000)

  const sub = sub2apiFromUsage({
    planName: "Max",
    subscription: {
      daily_usage_usd: 1, daily_limit_usd: 10,
      weekly_usage_usd: 3, weekly_limit_usd: 50,
      monthly_usage_usd: 20, monthly_limit_usd: 200,
      daily_reset_at: "2026-12-24T00:00:00Z",
    },
  })
  expect(sub.plan).toBe("Max")
  expect(sub.windows.map((w) => w.name)).toEqual(["每日额度", "每周额度", "每月额度"])
  expect(sub.windows[0]).toMatchObject({ name: "每日额度", amount: 1, limit: 10 })
  expect(sub.windows[0].resetsAt).toBe("2026-12-24T00:00:00.000Z")

  const wallet = sub2apiFromUsage({ balance: 80, usage: { total: { actual_cost: 20 } } })
  expect(wallet.balance).toBe("$80.00")
  expect(wallet.windows.find((w) => w.name === "额度")).toMatchObject({ amount: 20, limit: 100 })
})

test("Sub2API 账号 loader 与 usage 使用站点地址和 Bearer key", async () => {
  const seen = []
  await withFetch(async (url, init = {}) => {
    const target = new URL(String(url))
    seen.push({ path: target.pathname, auth: new Headers(init.headers).get("authorization") })
    if (target.pathname === "/v1/usage") {
      return json({ balance: 50, unit: "USD", usage: { total: { actual_cost: 5 } } })
    }
    if (target.pathname === "/v1/responses") return json({ status: "completed", output: [] })
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await Sub2apiSite1(store(), { sites: [{ id: "s2a", url: BASE }] })
    const auth = { type: "api", key: KEY, metadata: { baseURL: BASE } }
    const usage = await plugin.auth.usage(async () => auth)
    expect(usage.balance).toBe("$50.00")
    expect(usage.windows.find((w) => w.name === "额度")?.limit).toBe(55)

    const loader = await plugin.auth.loader(async () => auth)
    expect(loader.baseURL).toBe(BASE + "/v1")
    const response = await loader.fetch(`${BASE}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
    })
    expect(response.status).toBe(200)
    expect(seen.at(-1).auth).toBe(`Bearer ${KEY}`)
  })
})

test("网关 loader 注入 key、补 GPT Codex 身份与会话头，普通模型保留默认 UA", async () => {
  const seen = []
  await withFetch(async (url, init = {}) => {
    const target = new URL(String(url))
    seen.push({
      path: target.pathname,
      auth: new Headers(init.headers).get("authorization"),
      ua: new Headers(init.headers).get("user-agent"),
      session: new Headers(init.headers).get("session-id"),
      thread: new Headers(init.headers).get("thread-id"),
      window: new Headers(init.headers).get("x-codex-window-id"),
      install: new Headers(init.headers).get("x-codex-installation-id"),
    })
    if (target.pathname === "/v1/models") {
      return json({ data: [{ id: "gpt-6.1-sol", context_length: 400000 }, { id: "deepseek-chat" }] })
    }
    if (target.pathname === "/v1/responses") return json({ status: "completed", output: [] })
    if (target.pathname === "/v1/chat/completions") return json({ id: "x", choices: [] })
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await NewapiPlugin(store(), {})
    const auth = { type: "api", key: KEY, metadata: { baseURL: BASE } }
    const models = await plugin.provider.models({ models: {} }, { auth })
    expect(Object.keys(models).sort()).toEqual(["deepseek-chat", "gpt-6.1-sol"])
    expect(models["gpt-6.1-sol"].limit).toEqual({ context: 400000 })
    expect(models["deepseek-chat"].api.npm).toBe("@ai-sdk/openai-compatible")

    const loader = await plugin.auth.loader(async () => auth)
    const gpt = await loader.fetch(`${BASE}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi", prompt_cache_key: "cache-1" }),
    })
    expect(gpt.status).toBe(200)
    expect(seen.at(-1)).toMatchObject({
      auth: `Bearer ${KEY}`,
      ua: "codex_cli_rs/0.178.0",
      session: "cache-1",
      thread: "cache-1",
    })
    expect(seen.at(-1).window).toMatch(/^[0-9a-f-]{36}$/)
    expect(seen.at(-1).install).toMatch(/^[0-9a-f-]{36}$/)

    await loader.fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-chat", messages: [] }),
    })
    expect(seen.at(-1).ua).toBe("opencode/2.5.0")
  })
})

test("网关 loader 拒绝向账号站点以外的地址发送凭据", async () => {
  const plugin = await NewapiPlugin(store(), {})
  const loader = await plugin.auth.loader(async () => ({
    type: "api", key: KEY, metadata: { baseURL: BASE },
  }))
  await expect(loader.fetch("https://evil.example/v1/models")).rejects.toThrow("outside this account's API endpoint")
})

test("网关 config 提供占位模型并在刷新后移除占位", async () => {
  const plugin = await NewapiPlugin(store(), {})
  const cfg = { provider: {} }
  await plugin.config(cfg)
  expect(cfg.provider.newapi.name).toBe("New API")
  expect(cfg.provider.newapi.npm).toBe("@ai-sdk/openai-compatible")
  expect(Object.keys(cfg.provider.newapi.models)).toEqual([gatewayInternal.PLACEHOLDER])

  await withFetch(async () => json({ data: [{ id: "gpt-6.1-sol" }] }), async () => {
    const provider = { models: cfg.provider.newapi.models }
    const models = await plugin.provider.models(provider, {
      auth: { type: "api", key: KEY, metadata: { baseURL: BASE } },
    })
    expect(Object.keys(models)).toEqual(["gpt-6.1-sol"])
  })
})

test("同一个 NewAPI provider 下多个账号各自读取自己的模型清单和地址", async () => {
  const calls = []
  await withFetch(async (url, init = {}) => {
    const target = new URL(String(url))
    calls.push({ host: target.host, path: target.pathname, auth: new Headers(init.headers).get("authorization") })
    if (target.host === "a.example") return json({ data: [{ id: "gpt-6.1-sol" }] })
    if (target.host === "b.example") return json({ data: [{ id: "claude-opus-5" }, { id: "deepseek-chat" }] })
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await NewapiPlugin(store(), {})
    const method = plugin.auth.methods[0]
    const login = async (baseURL, apiKey) => {
      const pending = await method.authorize({ baseURL, apiKey })
      const result = await pending.callback()
      expect(result.type).toBe("success")
      return { ...result, type: "api" }
    }
    const authA = await login("https://a.example", "sk-aaa1111")
    const authB = await login("https://b.example", "sk-bbb2222")
    expect(authA.metadata.baseURL).toBe("https://a.example")
    expect(authB.metadata.baseURL).toBe("https://b.example")
    expect(authA.accountId).not.toBe(authB.accountId)

    const modelsA = await plugin.provider.models({ models: {} }, { auth: authA })
    const modelsB = await plugin.provider.models({ models: {} }, { auth: authB })
    expect(Object.keys(modelsA)).toEqual(["gpt-6.1-sol"])
    expect(Object.keys(modelsB).sort()).toEqual(["claude-opus-5", "deepseek-chat"])
    expect(modelsA["gpt-6.1-sol"].api.url).toBe("https://a.example/v1")
    expect(modelsB["deepseek-chat"].api.url).toBe("https://b.example/v1")

    const loaderA = await plugin.auth.loader(async () => authA)
    const loaderB = await plugin.auth.loader(async () => authB)
    expect(loaderA.baseURL).toBe("https://a.example/v1")
    expect(loaderB.baseURL).toBe("https://b.example/v1")
    const modelCalls = calls.filter((c) => c.path === "/v1/models").map((c) => `${c.host} ${c.auth}`)
    expect(modelCalls).toHaveLength(4)
    expect(modelCalls.slice(0, 2)).toEqual([
      "a.example Bearer sk-aaa1111",
      "b.example Bearer sk-bbb2222",
    ])
    expect(modelCalls.slice(2)).toEqual([
      "a.example Bearer sk-aaa1111",
      "b.example Bearer sk-bbb2222",
    ])
  })
})

test("不同地址各占一个 provider 行，同址账号并入同一 provider 不新增行", async () => {
  const options = {
    sites: [
      { id: "relay-a", kind: "newapi", name: "Relay A", url: BASE },
      { id: "relay-a-dup", kind: "newapi", name: "Relay A 第二账号", url: BASE },
      { id: "relay-b", kind: "newapi", name: "Relay B", url: "https://relay-b.example.test" },
    ],
  }
  const first = await NewapiSite1(store(), options)
  const second = await NewapiSite2(store(), options)
  expect(first.auth.provider).toBe("relay-a")
  expect(second.auth.provider).toBe("relay-b")
  expect(first.auth.methods[0].label).toBe("Relay A API key")
  expect(second.auth.methods[0].label).toBe("Relay B API key")
  // 同址第二条被忽略，第三个 slot 回落到第一个 provider，不会出现重复行
  const third = await NewapiSite3(store(), options)
  expect(third.auth.provider).toBe("relay-a")

  // 同一 provider 下可登录两个不同 key 的账号，各自读取自己的模型
  const plugin = await NewapiPlugin(store(), {})
  const login = async (baseURL, apiKey) => {
    const pending = await plugin.auth.methods[0].authorize({ baseURL, apiKey })
    const result = await pending.callback()
    expect(result.type).toBe("success")
    return { ...result, type: "api" }
  }
  await withFetch(async (url, init = {}) => {
    const auth = new Headers(init.headers).get("authorization")
    if (String(url).endsWith("/v1/models")) {
      if (auth === "Bearer sk-first-key") return json({ data: [{ id: "gpt-6.1-sol" }] })
      if (auth === "Bearer sk-second-key") return json({ data: [{ id: "claude-opus-5" }] })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const authA = await login(BASE, "sk-first-key")
    const authB = await login(BASE, "sk-second-key")
    const m1 = await plugin.provider.models({ models: {} }, { auth: authA })
    const m2 = await plugin.provider.models({ models: {} }, { auth: authB })
    expect(Object.keys(m1)).toEqual(["gpt-6.1-sol"])
    expect(Object.keys(m2)).toEqual(["claude-opus-5"])
  })
})

test("NewAPI provider 使用 New API 图标，Sub2API 不使用 New API 图标", async () => {
  const { NEWAPI_ICON } = gatewayInternal
  expect(NEWAPI_ICON.startsWith("data:image/svg+xml,")).toBe(true)
  expect(decodeURIComponent(NEWAPI_ICON)).toContain("<title>New API</title>")

  const newapi = await NewapiPlugin(store(), {})
  expect(newapi.auth.icon).toBe(NEWAPI_ICON)
  const newapiSite = await NewapiSite1(store(), { sites: [{ id: "relay-a", url: BASE }] })
  expect(newapiSite.auth.icon).toBe(NEWAPI_ICON)

  const sub = await Sub2apiPlugin(store(), {})
  expect(sub.auth.icon).toBeUndefined()
  const subSite = await Sub2apiSite1(store(), { sites: [{ id: "s2a", kind: "sub2api", url: BASE }] })
  expect(subSite.auth.icon).toBeUndefined()
})

test("网关每个导出函数都返回带 auth 钩子的 provider", async () => {
  for (const factory of [NewapiPlugin, Sub2apiPlugin]) {
    const plugin = await factory(store(), {})
    expect(typeof plugin.auth.loader).toBe("function")
    expect(Array.isArray(plugin.auth.methods)).toBe(true)
    expect(plugin.auth.methods.length).toBeGreaterThan(0)
  }
})
