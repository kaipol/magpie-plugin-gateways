// Pirten 不支持上下文压缩：上游对压缩请求返回 HTTP 400（甚至转 503 未知模型），
// 既失败又可能消耗会话调用次数。默认通过 Magpie 网关中间件在选供应商前把压缩请求
// 改道到用户配置的备用模型（compactModel，走 Magpie 自己的路由与账号池，不经手 Pirten 的 key）。
// 本文件只用纯 JS 与 Web API（不用 Buffer/atob），同时兼容 Bun 宿主与 Magpie 网关的 moejs 引擎。

export const DEFAULT_PIRTEN_COMPACT_MODEL = "qingxiang/gpt-6.1-sol"

const COMPACT_PROMPT_START = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task."
const COMPACT_PROMPT_END = "Be concise, structured, and focused on helping the next LLM seamlessly continue the work."
const COMPACT_PROMPT_RE = /(?:summarize|summary of)\s+(?:the\s+)?(?:conversation|context|chat)\s+(?:so\s+far|for\s+compaction|to\s+compact)|context\s+compaction\s+(?:summary|request)|compaction\s+summary\s+request/i

function partText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map(part => {
    if (typeof part === "string") return part
    return part && typeof part.text === "string" ? part.text : ""
  }).filter(Boolean).join("\n")
}

function requestKind(metadata) {
  if (typeof metadata !== "string") return metadata?.request_kind
  try { return JSON.parse(metadata)?.request_kind } catch { return undefined }
}

// 注意：不能仅凭历史里存在 type:"compaction" 的结果项判为压缩请求——
// 压缩完成后后续每一轮都会带着该检查点项，误判会把后续所有对话都改道到 compactModel。
export function isPirtenCompactRequest(body, headers, path) {
  if (!body || typeof body !== "object") return false
  if (typeof path === "string" && /\/responses\/compact\/?(?:\?|$)/.test(path)) return true
  const kind = requestKind(body.client_metadata?.["x-codex-turn-metadata"]) ??
    (headers?.get ? requestKind(headers.get("x-codex-turn-metadata")) : undefined)
  if (kind === "compaction") return true
  if (!Array.isArray(body.input) || !body.input.length) return false
  const last = body.input[body.input.length - 1]
  if (last?.type === "compaction_trigger") return !kind || kind === "compaction"
  if (Array.isArray(body.context_management) && body.context_management.some(item => item?.type === "compaction") && last?.role === "user") {
    return true
  }
  if (last?.role !== "user") return false
  const text = partText(last.content).trim()
  if (text.startsWith(COMPACT_PROMPT_START) && text.endsWith(COMPACT_PROMPT_END)) {
    if (!body.tools?.length) return true
  }
  // Magpie 把压缩请求转换为普通 Responses 摘要任务时可能把交接说明放在 instructions 里
  if (!body.tools?.length && typeof body.instructions === "string" && COMPACT_PROMPT_RE.test(body.instructions) &&
      text.length < 400) {
    return true
  }
  return false
}

export function resolveCompactTarget(raw, defaultModel = DEFAULT_PIRTEN_COMPACT_MODEL) {
  if (raw === undefined || raw === null) raw = defaultModel
  const value = String(raw).trim()
  if (value.toLowerCase() === "passthrough") return { mode: "passthrough" }
  // 只允许 provider/model 形式，且不能指回 pirten 自己（否则改道变成自循环打 Pirten）
  if (/^[^\s/]+\/.+$/.test(value) && !/^pirten\//i.test(value)) return { mode: "reroute", model: value }
  return { mode: "reject" }
}

export function targetsPirtenProvider(body, ctx) {
  const id = ctx?.provider?.id ?? ctx?.providerId
  if (id === "pirten") return true
  for (const m of [ctx?.model, body?.model]) {
    if (typeof m === "string" && /^pirten\//i.test(m)) return true
  }
  return false
}

export function compactMiddlewarePlan(body, ctx, path) {
  if (!targetsPirtenProvider(body, ctx)) return { type: "ignore" }
  if (!isPirtenCompactRequest(body, ctx?.headers, path)) return { type: "ignore" }
  const target = resolveCompactTarget(ctx?.options?.compactModel)
  if (target.mode === "passthrough") return { type: "ignore" }
  if (target.mode === "reroute") return { type: "reroute", model: target.model }
  return {
    type: "reject",
    status: 409,
    message: "Pirten 不支持上下文压缩：已在本地拦截，未消耗 Pirten 调用。请在插件选项 compactModel 中填入已登录的不限轮数供应商模型（如 qingxiang/gpt-6.1-sol）用于改道压缩，或直接新开会话继续。",
  }
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
function decodeBase64Url(input) {
  const s = String(input).replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "")
  const bytes = []
  let buffer = 0, bits = 0
  for (let i = 0; i < s.length; i++) {
    const value = BASE64_CHARS.indexOf(s[i])
    if (value < 0) continue
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((buffer >> bits) & 0xff)
    }
  }
  // UTF-8 解码
  let out = ""
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b < 0x80) { out += String.fromCharCode(b); continue }
    const len = b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4
    let cp = b & (0x7f >> len)
    for (let k = 1; k < len && i + 1 < bytes.length; k++) cp = (cp << 6) | (bytes[++i] & 0x3f)
    out += cp <= 0xffff ? String.fromCharCode(cp) : String.fromCodePoint(cp)
  }
  return out.trim()
}

// 压缩改道成功后，客户端后续请求里可能带着 compaction 结果项（Magpie 的 magpie1: 文本或本地模型生成的检查点）。
// Pirten 只接受文本对话；把已知文本检查点展开为普通用户消息，避免未知条目类型被上游拒绝。
export function expandPirtenCompactionItems(input) {
  if (!Array.isArray(input)) return input
  let changed = false
  const next = input.map(item => {
    if (item?.type !== "compaction") return item
    changed = true
    const raw = typeof item.encrypted_content === "string" && item.encrypted_content.startsWith("magpie1:")
      ? decodeBase64Url(item.encrypted_content.slice("magpie1:".length))
      : ""
    const text = raw || "（前段上下文已压缩为检查点摘要，具体细节请以当前文件与工具查询结果为准。）"
    return { role: "user", content: [{ type: "input_text", text: `[前文压缩检查点摘要]\n${text}` }] }
  })
  return changed ? next : input
}
