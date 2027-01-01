import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PirtenPlugin } from "../index.mjs"

const base = "https://free.pirten.com/v1"
const geminiBase = "https://free.pirten.com/v1beta"
const KEY = "sk-pirten-gemini-test"
const MODEL = "gemini-4-neon-high"

async function withDirectory(check) {
  const directory = await mkdtemp(join(tmpdir(), "pirten-gemini-"))
  try {
    await check(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json" },
})

test("Pirten 模型清单把 /v1beta 的 gemini 合并进 OpenAI 兼容列表，并标成 google 协议", async () => {
  const seen = []
  await withFetch(async (url, init = {}) => {
    const target = new URL(String(url))
    const headers = new Headers(init.headers)
    seen.push({
      path: target.pathname,
      bearer: headers.get("authorization"),
      google: headers.get("x-goog-api-key"),
    })
    if (target.pathname === "/v1/models") {
      expect(headers.get("authorization")).toBe(`Bearer ${KEY}`)
      return json({ data: [{ id: "gpt-6.3-astra" }] })
    }
    if (target.pathname === "/v1beta/models") {
      expect(headers.get("x-goog-api-key")).toBe(KEY)
      return json({
        models: [{
          name: `models/${MODEL}`,
          displayName: "Gemini 4 Neon High",
          inputTokenLimit: 1000000,
          outputTokenLimit: 65536,
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        }],
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    await withDirectory(async directory => {
      const plugin = await PirtenPlugin({ directory }, { toolProbe: false })
      const auth = { type: "api", key: KEY, metadata: { site: "pirten" } }
      const models = await plugin.provider.models({ models: {} }, { auth })
      expect(Object.keys(models).sort()).toEqual(["gemini-4-neon-high", "gpt-6.3-astra"])
      const gemini = models[MODEL]
      expect(gemini.api).toEqual({
        id: MODEL,
        url: geminiBase,
        npm: "@ai-sdk/google",
      })
      expect(gemini.limit.context).toBe(200000)
      // 工具探测走 Responses，gemini 必须跳过，否则会打出错误的协议探测
      expect(seen.map(item => item.path).sort()).toEqual(["/v1/models", "/v1beta/models"])
    })
  })
})

test("Pirten 的 gemini 请求改走 x-goog-api-key，不再携带 OpenAI Bearer", async () => {
  const seen = []
  await withFetch(async (url, init = {}) => {
    const target = new URL(String(url))
    const headers = new Headers(init.headers)
    if (target.pathname === "/v1beta/models") {
      return json({ models: [{ name: `models/${MODEL}`, inputTokenLimit: 1000000, outputTokenLimit: 65536 }] })
    }
    if (target.pathname.endsWith(":generateContent")) {
      seen.push({
        path: target.pathname,
        bearer: headers.get("authorization"),
        google: headers.get("x-goog-api-key"),
        ua: headers.get("user-agent"),
      })
      return json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })
    }
    if (target.pathname === "/v1/models") return json({ data: [] })
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    await withDirectory(async directory => {
      const plugin = await PirtenPlugin({ directory }, { toolProbe: false })
      const auth = { type: "api", key: KEY, metadata: { site: "pirten" } }
      const client = await plugin.auth.loader(async () => auth)
      const res = await client.fetch(`${geminiBase}/models/${MODEL}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          tools: [{ functionDeclarations: [{ name: "record_step", parameters: { type: "object", properties: {} } }] }],
        }),
      })
      expect(res.status).toBe(200)
      expect(seen).toHaveLength(1)
      expect(seen[0].bearer).toBeNull()
      expect(seen[0].google).toBe(KEY)
      expect(seen[0].path).toBe(`/v1beta/models/${MODEL}:generateContent`)
    })
  })
})

test("宿主按 loader base 拼出的 /v1/models 路径在上游被改写回 /v1beta/models", async () => {
  const seen = []
  await withFetch(async (url, init = {}) => {
    const target = new URL(String(url))
    if (target.pathname === "/v1beta/models") {
      return json({ models: [{ name: `models/${MODEL}`, inputTokenLimit: 1000000, outputTokenLimit: 65536 }] })
    }
    if (target.pathname === "/v1/models") return json({ data: [] })
    seen.push(target.pathname + target.search)
    return json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })
  }, async () => {
    await withDirectory(async directory => {
      const plugin = await PirtenPlugin({ directory }, { toolProbe: false })
      const auth = { type: "api", key: KEY, metadata: { site: "pirten" } }
      const client = await plugin.auth.loader(async () => auth)
      const res = await client.fetch(`${base}/models/${MODEL}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          tools: [{ functionDeclarations: [{ name: "record_step", parameters: { type: "object", properties: {} } }] }],
        }),
      })
      expect(res.status).toBe(200)
      expect(seen).toEqual([`/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`])
    })
  })
})