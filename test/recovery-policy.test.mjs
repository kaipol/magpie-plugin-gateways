// 仅依赖本次编写的恢复模块和 Node 标准库，可独立于上游插件测试运行。
import { test } from "node:test"
import assert from "node:assert/strict"
import { recoveryFailure, recoveryKind, recoveryPlan, recoveryRequestAllowed,
  recoveryTransportFailure, readRecoveryJSON, waitForRecovery } from "../recovery.mjs"

const state = () => ({ attempts: 0, loopAttempts: 0, waitedMs: 0 })
const base = "https://api.example.test/v1"
const body = JSON.stringify({ model: "gpt-test", input: [{ role: "user", content: "task" }] })

test("仅同源 GPT POST Responses 和客户端 function 工具可以恢复", () => {
  const allowed = (url, method, text = body) => recoveryRequestAllowed(url, { method }, base, text)
  assert.equal(allowed(`${base}/responses`, "POST"), true)
  assert.equal(allowed(`${base}/responses`, "GET"), false)
  assert.equal(allowed("https://other.test/v1/responses", "POST"), false)
  assert.equal(allowed(`${base}/chat/completions`, "POST"), false)
  assert.equal(allowed(`${base}/responses`, "POST", body.replace("gpt-test", "claude-test")), false)
  for (const tools of [[{ type: "web_search" }], [{ type: "custom" }], {}, null]) {
    assert.equal(allowed(`${base}/responses`, "POST", JSON.stringify({ ...JSON.parse(body), tools })), false)
  }
  assert.equal(allowed(`${base}/responses`, "POST", JSON.stringify({ ...JSON.parse(body), tools: [{ type: "function", name: "local" }] })), true)
})

test("错误对象与正文严格分离，已完成响应不作恢复", () => {
  const failure = { message: "loop detected: request looped back", type: "upstream_error" }
  assert.equal(recoveryKind(recoveryFailure({ type: "response.failed", response: { error: failure } })), "loop")
  assert.equal(recoveryKind(recoveryFailure({ error: "Upstream access forbidden" })), "transient")
  assert.equal(recoveryFailure({ type: "response.output_text.delta", delta: JSON.stringify({ error: failure }) }), undefined)
  assert.equal(recoveryFailure({ type: "response.completed", response: { error: failure } }), undefined)
  assert.equal(recoveryFailure({ status: "completed", error: failure }), undefined)
})

test("永久错误优先于 HTTP 503 或 upstream_error", () => {
  for (const message of [
    "invalid_api_key",
    "insufficient_quota",
    "permission denied",
    "unauthorized",
    "context_length_exceeded",
    "session_turn_limit_exceeded",
    "billing error",
    "content_filter",
    "group_deleted",
    "quota_exhausted",
    "API Key is not assigned to any group and cannot be used",
    "insufficient dedicated balance for this group",
    "model_not_found",
    "MODEL_NOT_SUPPORTED_BY_GROUP",
    "The model gpt-6.3-astra is not available",
    "model is unavailable",
  ]) {
    assert.equal(recoveryKind({ status: 503, type: "upstream_error", message }), undefined, message)
  }
  assert.equal(recoveryKind({ status: 401, message: "loop detected" }), undefined)
  assert.equal(recoveryKind({ status: 403, message: "Forbidden" }), undefined)
  assert.equal(recoveryKind({ status: 403, message: "Upstream access forbidden" }), "transient")
  for (const status of [408, 429, 500, 502, 503, 504]) assert.equal(recoveryKind({ status }), "transient")
})

test("普通故障最多两次重试，loop 用毫秒级退避单独重试两次", () => {
  const s = state()
  assert.deepEqual(recoveryPlan({ status: 503 }, s), { delay: 2000, loop: false })
  assert.deepEqual(recoveryPlan({ status: 503 }, { ...s, attempts: 1, waitedMs: 2000 }), { delay: 5000, loop: false })
  assert.equal(recoveryPlan({ status: 503 }, { ...s, attempts: 2 }), undefined)
  // 上游路由死循环换一次节点就好，不值得等 10 秒，也不该吃 15 秒预算。
  assert.deepEqual(recoveryPlan({ message: "loop detected" }, s), { delay: 200, loop: true })
  assert.deepEqual(recoveryPlan({ message: "loop detected" }, { ...s, loopAttempts: 1, waitedMs: 12000 }), { delay: 200, loop: true })
  assert.equal(recoveryPlan({ message: "loop detected" }, { ...s, loopAttempts: 2 }), undefined)
})

test("遵守 Retry-After；服务器要求超预算时不抢跑", () => {
  assert.deepEqual(recoveryPlan({ status: 429 }, state(), "12"), { delay: 12000, loop: false })
  assert.equal(recoveryPlan({ status: 429 }, state(), "60"), undefined)
  const now = Date.parse("2026-12-10T12:00:00Z")
  assert.equal(recoveryPlan({ status: 429 }, state(), "Thu, 10 Dec 2026 12:00:08 GMT", now).delay, 8000)
})

test("仅明确的连接故障可以重试，用户取消和未知异常不重试", () => {
  assert.equal(recoveryKind(recoveryTransportFailure({ cause: { code: "ECONNRESET" } })), "transient")
  assert.equal(recoveryTransportFailure(new DOMException("stop", "AbortError")), undefined)
  assert.equal(recoveryTransportFailure({ name: "TimeoutError", code: "ETIMEDOUT" }), undefined)
  assert.equal(recoveryTransportFailure(new TypeError("bad request")), undefined)
})

test("退避可以被客户端立即取消", async () => {
  const controller = new AbortController()
  const reason = new DOMException("manual stop", "AbortError")
  const waiting = waitForRecovery(10000, controller.signal)
  controller.abort(reason)
  await assert.rejects(waiting, error => error === reason)
  assert.throws(() => waitForRecovery(10, controller.signal), error => error === reason)
})

test("错误正文有界读取，不破坏原始响应，HTML 与未读完可区分", async () => {
  const response = Response.json({ error: { message: "temporary upstream error" } }, { status: 503 })
  assert.equal((await readRecoveryJSON(response)).error.message, "temporary upstream error")
  assert.equal((await response.json()).error.message, "temporary upstream error")
  const html = new Response("<html>502 Bad Gateway</html>", { status: 502 })
  assert.equal(await readRecoveryJSON(html), null)
  assert.match(await html.text(), /Bad Gateway/)
  const large = new Response("x".repeat(70000))
  assert.equal(await readRecoveryJSON(large), undefined)
  assert.equal((await large.text()).length, 70000)
})
