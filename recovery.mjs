// 只恢复尚未交付给客户端的 GPT Responses 请求，不创建会话或伪造用户消息。
const TRANSIENT = /upstream(?:[_ ](?:error|unavailable|timeout))|upstream access forbidden|unable to forward upstream|temporar(?:y|ily)|service unavailable|overloaded|bad gateway|gateway timeout/i
const PERMANENT = /session[_ ]?turn|turn[_ ]?limit|context[_ ]?length|maximum context|invalid[_ ]?(?:request|parameter|argument|model|api[_ ]?key)|authentication|permission|unauthori[sz]ed|not assigned to any group|insufficient[_ ]+(?:dedicated[_ ]+)?(?:quota|balance)|quota[_ ]?(?:exceeded|exhausted)|model[_ ]?(?:not[_ ]?found|unavailable|not[_ ]?available|does[_ ]?not[_ ]?exist)|billing|content[_ ]?filter|safety|refusal|not[_ ]?supported|client_not_allowed|group[_ ]?(?:deleted|key_unavailable)/i
const MODEL_UNAVAILABLE = /model(?:[_ ]+is)?[_ ]*(?:not[_ ]?found|unavailable|not[_ ]?available|does[_ ]?not[_ ]?exist)|model\s+[^:\n]{1,120}\s+(?:is|was\s+)?(?:not\s+available|unavailable|not\s+found|not\s+supported|does\s+not\s+exist)/i
const LOOP = /loop[_ ]?detected|request[_ ]?loop|looped back/i
const CONNECTION = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"])
const MAX_ERROR_BYTES = 64 * 1024
const CLIENT_REJECTION = /client_not_allowed|仅支持最新交互式官方编程客户端|编程客户端使用|missing_engine_fingerprint|codex_cli_only/i
const NON_INTERACTIVE_CLIENT_REJECTION = /无头批处理|headless(?:[\s-]+(?:batch|execution|mode))|(?:batch|non[- ]interactive)[\s-]+(?:processing|mode|execution)|codex[\s_-]+(?:exec|batch|sdk)/i

function asText(value) {
  if (typeof value === "string") return value
  try { return JSON.stringify(value) ?? "" } catch { return "" }
}

export function isClientRejection(value) {
  return CLIENT_REJECTION.test(asText(value))
}

export function isNonInteractiveClientRejection(value) {
  return NON_INTERACTIVE_CLIENT_REJECTION.test(asText(value))
}

export function isResponsesPost(input, init, baseUrl) {
  try {
    const url = new URL(input?.url ?? String(input))
    const base = new URL(baseUrl)
    return url.origin === base.origin && url.pathname === `${base.pathname.replace(/\/$/, "")}/responses` &&
      String(init?.method ?? input?.method ?? "GET").toUpperCase() === "POST"
  } catch {
    return false
  }
}

export function recoveryRequestAllowed(input, init, baseUrl, body) {
  if (!isResponsesPost(input, init, baseUrl)) return false
  try {
    const parsed = JSON.parse(body)
    return /^gpt-/i.test(parsed?.model ?? "") &&
      (typeof parsed.input === "string" || Array.isArray(parsed.input)) &&
      // 内置服务端工具可能已经有副作用，即使尚未交付输出也不重试。
      (parsed.tools === undefined || Array.isArray(parsed.tools) && parsed.tools.every(tool => tool?.type === "function")) &&
      !parsed.background
  } catch {
    return false
  }
}

// 不把普通输出中的 error 文本、工具输出或模型正文当成网关故障。
export function recoveryFailure(payload, eventType) {
  if (!payload || typeof payload !== "object") return undefined
  const type = payload.type ?? eventType
  if (["response.completed", "response.incomplete"].includes(type) ||
      payload.status === "completed" || payload.response?.status === "completed") return undefined
  let error = payload.response?.error ?? payload.error
  if (error == null && (["error", "response.failed", "response.error", "upstream_error", "server_error"].includes(type) ||
      eventType === "error" || !type && typeof payload.code === "string" && typeof payload.message === "string")) error = payload
  if (typeof error === "string") error = { message: error }
  if (!error || typeof error !== "object") return undefined
  const status = payload.response?.status_code ?? payload.status_code
  return {
    message: typeof error.message === "string" ? error.message : "",
    code: typeof error.code === "string" ? error.code : "",
    type: typeof error.type === "string" ? error.type : "",
    ...(Number.isInteger(status) ? { status } : {}),
  }
}

export function hasResponseOutput(payload) {
  return [payload, payload?.response].some(value =>
    Array.isArray(value?.output) && value.output.length > 0 ||
    typeof value?.output_text === "string" && value.output_text.length > 0 ||
    Array.isArray(value?.choices) && value.choices.length > 0)
}

// 只认通道明确拒绝工具调用的措辞。拒绝并行调用、某个 tool_choice 或特定格式不代表禁用工具。
export function rejectsToolCalls(failure, httpStatus) {
  if (!failure || [httpStatus, failure.status].some(status => status != null && ![200, 400, 422].includes(status))) return false
  const message = failure.message?.trim() ?? ""
  if (/rate[_ ]?limit|quota|billing|auth|permission|client_not_allowed|session_turn_limit/i.test(`${failure.code} ${failure.type} ${message}`)) return false
  return /\bonly supports chat completions\b/i.test(message) ||
    /\bdoes not support (?:tools|functions|function calling|tool calls?)[.!]?$/i.test(message) ||
    /^(?:tool[_ ]?calls?|tools) (?:is |are )?not (?:supported|available|allowed)(?: (?:for|on|by) this (?:model|account))?[.!]?$/i.test(message)
}

export function recoveryKind(failure) {
  if (!failure || rejectsToolCalls(failure)) return undefined
  const text = [failure.code, failure.type, failure.message].filter(Boolean).join(" ")
  // 永久错误优先，不能因为 status=503 或附带 upstream_error 就重试。
  if (PERMANENT.test(text) || MODEL_UNAVAILABLE.test(text)) return undefined
  if ([401, 402, 403, 404, 422].includes(failure.status)) {
    return failure.status === 403 && /upstream access forbidden/i.test(text) ? "transient" : undefined
  }
  if (LOOP.test(text)) return "loop"
  if ([408, 429, 500, 502, 503, 504].includes(failure.status) || TRANSIENT.test(text)) return "transient"
  return undefined
}

export function recoveryTransportFailure(error) {
  // 用户停止和超时信号不得变成新的请求；只重试明确的连接级错误。
  if (["AbortError", "TimeoutError"].includes(error?.name)) return undefined
  const code = error?.cause?.code ?? error?.code
  return CONNECTION.has(code) ? { code: "upstream_unavailable", message: code } : undefined
}

// 上游把请求在节点池里转回了自己（loop detected），换一次就能命中正常节点，
// 所以用毫秒级退避立即重发，既不值得等 10 秒，也不该占用 15 秒的总退避预算。
export const LOOP_RETRY_DELAY_MS = 200
export const LOOP_RETRY_ATTEMPTS = 2

export function recoveryPlan(failure, state, retryAfter, now = Date.now()) {
  const kind = recoveryKind(failure)
  if (!kind) return undefined
  if (kind === "loop") {
    const used = Number.isSafeInteger(state.loopAttempts) ? state.loopAttempts : 0
    return used < LOOP_RETRY_ATTEMPTS ? { delay: LOOP_RETRY_DELAY_MS, loop: true } : undefined
  }
  if (state.attempts >= 2) return undefined
  let delay = [2000, 5000][state.attempts]
  if (retryAfter != null && String(retryAfter).trim()) {
    const value = String(retryAfter).trim()
    const seconds = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN
    const date = Date.parse(value)
    const requested = Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(date) ? Math.max(0, date - now) : NaN
    if (Number.isFinite(requested)) delay = Math.max(delay, requested)
  }
  // 所有退避加起来最多 15 秒；服务器要求更久时原样交还错误，不抢跑。
  if (!Number.isFinite(delay) || state.waitedMs + delay > 15000) return undefined
  return { delay, loop: kind === "loop" }
}

export function waitForRecovery(ms, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    let timer
    const finish = error => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      if (error !== undefined) reject(error)
      else resolve()
    }
    const abort = () => finish(signal.reason ?? new DOMException("Aborted", "AbortError"))
    signal?.addEventListener("abort", abort, { once: true })
    timer = setTimeout(() => finish(), ms)
    if (signal?.aborted) abort()
  })
}

// 有界读取错误正文；undefined 表示未能完整读取。
export async function readRecoveryText(response, signal) {
  signal?.throwIfAborted()
  const reader = response.clone().body?.getReader()
  if (!reader) return undefined
  let timer
  let abort
  const stopped = new Promise(resolve => {
    timer = setTimeout(() => resolve(null), 1000)
    abort = () => resolve(null)
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
  })
  try {
    const decoder = new TextDecoder()
    let text = ""
    let bytes = 0
    for (;;) {
      const chunk = await Promise.race([reader.read(), stopped])
      if (!chunk) return undefined
      if (chunk.done) {
        text += decoder.decode()
        return text
      }
      bytes += chunk.value.byteLength
      if (bytes > MAX_ERROR_BYTES) return undefined
      text += decoder.decode(chunk.value, { stream: true })
    }
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
    // tee 的一侧取消可能等待另一侧，不能 await，否则会卡住原响应。
    reader.cancel().catch(() => {})
  }
}

export async function readRecoveryJSON(response, signal) {
  const text = await readRecoveryText(response, signal)
  if (text === undefined) return undefined
  try { return JSON.parse(text) } catch { return null }
}
