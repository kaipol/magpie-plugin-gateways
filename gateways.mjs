// Gateway aggregation providers for Magpie:
//   - NewAPI / One API relay sites (base URL + relay API key, optional system
//     access token for wallet balance, subscriptions and daily check-in)
//   - Sub2API sites (base URL + API key, /v1/usage plan/balance/limits)
//   - Plain OpenAI-compatible gateways (base URL + API key, /v1/models catalog,
//     Chat Completions / Responses routing by model name)
//
// Like the newapi/sub2api community plugins, several accounts pool under one
// provider (or under per-site providers configured via options.sites), so
// Magpie routes across keys/sites for the same model family.

import { createHash } from "node:crypto"

const TIMEOUT_MS = 15000
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/
const SLOTS = 8

const CHAT = "@ai-sdk/openai-compatible"
const RESPONSES = "@ai-sdk/openai"
const MESSAGES = "@ai-sdk/anthropic"

const PLACEHOLDER = "gateway-placeholder"
const DEFAULT_UA = "opencode/2.5.0"
const CODEX_UA = "codex_cli_rs/0.178.0"

const DAY = 24 * 60 * 60 * 1000

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

function beijingClock(now = Date.now()) {
  const shifted = new Date(now + BEIJING_OFFSET_MS)
  return {
    day: shifted.toISOString().slice(0, 10),
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  }
}

function nextBeijingMidnight(now = Date.now()) {
  const shifted = new Date(now + BEIJING_OFFSET_MS)
  shifted.setUTCHours(24, 0, 0, 0)
  return new Date(shifted.getTime() - BEIJING_OFFSET_MS).toISOString()
}

function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return String(url ?? "")
  }
}

// root strips a trailing /v1 (or /v1beta) and slashes from a site address.
function root(url) {
  return String(url ?? "").trim().replace(/\/+$/, "").replace(/\/v1(?:beta)?$/, "")
}

function checkURL(value) {
  const base = root(value)
  if (!base) return "An address such as https://api.example.com"
  try {
    const u = new URL(base)
    if (u.protocol !== "https:" && u.protocol !== "http:") return "The address starts with https://"
    if (u.username || u.password || u.search || u.hash) {
      return "The address must not contain credentials, a query or a fragment"
    }
  } catch {
    return "An address such as https://api.example.com"
  }
  return undefined
}

function slug(base) {
  return hostOf(base)
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
}

function fingerprint(...parts) {
  return createHash("sha256").update(parts.map((p) => JSON.stringify(p ?? "")).join("|")).digest("hex")
}

function stableUUID(...parts) {
  const hex = fingerprint(...parts).slice(0, 32)
  const id = hex.slice(0, 12) + "4" + hex.slice(13, 16) + (8 + (parseInt(hex[16], 16) & 3)).toString(16) + hex.slice(17)
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
}

function stringList(v) {
  return Array.isArray(v)
    ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
    : []
}

// A pattern written /like-this/ is a regular expression; anything else is an
// exact id or a trailing-* prefix.
function modelAllowed(id, allow, deny) {
  const hit = (pat) => {
    if (pat.startsWith("/") && pat.endsWith("/") && pat.length > 2) {
      try {
        return new RegExp(pat.slice(1, -1), "i").test(id)
      } catch {
        return false
      }
    }
    if (pat.endsWith("*")) return id.toLowerCase().startsWith(pat.slice(0, -1).toLowerCase())
    return id === pat
  }
  if (deny?.length && deny.some(hit)) return false
  if (allow?.length) return allow.some(hit)
  return true
}

// siteKind normalizes the gateway kind a sites entry belongs to. Entries in
// the shared `sites` option default to NewAPI (the original use); use the
// kind field or the per-kind arrays (newapiSites / sub2apiSites / openaiSites)
// to put a site under Sub2API or an OpenAI-compatible gateway.
function siteKind(s) {
  const raw = typeof s?.kind === "string"
    ? s.kind
    : typeof s?.type === "string"
      ? s.type
      : ""
  const value = raw.trim().toLowerCase()
  if (!value) return "newapi"
  if (["newapi", "new-api", "oneapi", "one-api"].includes(value)) return "newapi"
  if (["sub2api", "sub-2api"].includes(value)) return "sub2api"
  if (["openai", "openai-compatible", "openai-compatible-gateway", "openai-gateway", "openai_compatible", "openai_gateway"].includes(value)) return "openai"
  return null
}

function sitesOf(options, tell, kind = "newapi") {
  const raw = []
  const push = (list, forced) => {
    if (!Array.isArray(list)) return
    for (const s of list) raw.push({ s, forced })
  }
  push(options?.newapiSites, "newapi")
  push(options?.sub2apiSites, "sub2api")
  push(options?.openaiSites, "openai")
  push(options?.openaiGatewaySites, "openai")
  push(options?.sites, undefined)

  const defaultId = kind === "newapi" ? "newapi" : kind === "sub2api" ? "sub2api" : "openai-gateway"
  const out = []
  const seenIds = new Set([defaultId])
  const seenBase = new Map()
  for (const [i, { s, forced }] of raw.entries()) {
    const why = (m) => tell && console.error(`magpie-plugin-gateways: sites entry left out: ${m}`)
    const entryKind = forced ?? siteKind(s)
    if (entryKind === null) {
      why(`unknown kind "${String(s?.kind ?? s?.type ?? "")}" (use newapi, sub2api or openai)`)
      continue
    }
    if (entryKind !== kind) continue
    const rawUrl = s?.url ?? s?.baseURL ?? s?.baseUrl
    const hasURL = typeof rawUrl === "string" && rawUrl.trim() !== ""
    if (hasURL) {
      const bad = checkURL(rawUrl)
      if (bad) {
        why(bad)
        continue
      }
    }
    const base = hasURL ? root(rawUrl) : undefined
    // Different addresses are separate providers; accounts on the same address
    // pool under one provider (sign in again for another account). So a second
    // entry with the same address is not a new provider row.
    if (base && seenBase.has(base)) {
      why(`address ${base} already has provider "${seenBase.get(base)}"; add another account by signing in again there`)
      continue
    }
    const explicitId = typeof s?.id === "string" && s.id.trim() ? s.id.trim() : ""
    let siteId = explicitId || (base ? slug(base) : "")
    if (!siteId) {
      why("no id, and no url to derive one from")
      continue
    }
    if (!explicitId) {
      const stem = siteId.slice(0, 36)
      let n = 2
      while (seenIds.has(siteId) && n < 100) {
        siteId = `${stem}-${n++}`
      }
    }
    if (!ID_RE.test(siteId)) {
      why(`id "${siteId}": lower-case letters, digits, - and _, at most 40`)
      continue
    }
    if (seenIds.has(siteId)) {
      why(`id "${siteId}" is taken`)
      continue
    }
    if (out.length === SLOTS) {
      why(`only ${SLOTS} sites can be providers per gateway kind`)
      continue
    }
    seenIds.add(siteId)
    if (base) seenBase.set(base, siteId)
    const name = typeof s?.name === "string" && s.name.trim() ? s.name.trim() : siteId
    const models = stringList(s?.models)
    const exclude = stringList(s?.exclude ?? s?.excludeModels)
    out.push({ id: siteId, name, base, models, exclude })
  }
  return out
}

// ---- model metadata helpers ------------------------------------------------

const CHAT_ENDPOINTS = ["openai", "openai-response", "anthropic", "gemini"]

function npmOf(id) {
  const s = String(id).toLowerCase()
  if (/^claude-/.test(s) || s.startsWith("anthropic/")) return MESSAGES
  if (/^(gpt-|o\d|codex-|chatgpt-)/.test(s)) return RESPONSES
  return CHAT
}

function isChatModel(m) {
  const eps = Array.isArray(m?.endpoints) ? m.endpoints : []
  return !eps.length || eps.some((e) => CHAT_ENDPOINTS.includes(e))
}

function reasoningLevelsOf(m) {
  const levels = []
  for (const o of Array.isArray(m?.reasoning_options) ? m.reasoning_options : []) {
    if (o?.type !== "effort" || !Array.isArray(o.values)) continue
    for (const v of o.values) if (typeof v === "string" && v.trim() && !levels.includes(v.trim())) levels.push(v.trim())
  }
  if (Array.isArray(m?.supported_reasoning_levels)) {
    for (const level of m.supported_reasoning_levels) {
      const effort = typeof level === "string" ? level : level?.effort
      if (typeof effort === "string" && effort.trim() && !levels.includes(effort.trim())) levels.push(effort.trim())
    }
  }
  return levels.length ? levels : undefined
}

function serviceTiersOf(m) {
  const value = m?.service_tiers ?? m?.serviceTiers
  if (!Array.isArray(value)) return undefined
  const out = []
  for (const tier of value) {
    const raw = typeof tier === "string" ? tier : tier?.id
    if (typeof raw !== "string") continue
    const id = raw.trim().toLowerCase()
    if (/^[a-z][a-z0-9_-]{0,63}$/.test(id) && !out.includes(id)) out.push(id)
  }
  return out.length ? out : undefined
}

function limitOf(m) {
  const limit = {}
  for (const [field, values] of [
    ["context", [m?.limit?.context, m?.context_length, m?.context_window]],
    ["input", [m?.limit?.input, m?.max_input_tokens]],
    ["output", [m?.limit?.output, m?.max_output_tokens]],
  ]) {
    for (const value of values) {
      const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value
      if (!Number.isSafeInteger(n) || n <= 0) continue
      limit[field] = n
      break
    }
  }
  return Object.keys(limit).length ? limit : undefined
}

// runtimeModel builds Magpie's internal model shape for a listed model.
function runtimeModel(m, baseUrl, providerID, was) {
  const id = m.id
  const npm = npmOf(id)
  const levels = reasoningLevelsOf(m)
  const tiers = serviceTiersOf(m)
  const kept = was?.variants && typeof was.variants === "object" && Object.keys(was.variants).length ? was.variants : undefined
  const reasoning = m.reasoning === true || !!levels?.length || !!kept ||
    /think|reason|^o\d|gpt-5|qwq|r1/i.test(id)
  const variants = {}
  for (const level of levels ?? (reasoning ? ["low", "medium", "high"] : [])) variants[level] = {}
  const limit = limitOf(m)
  const displayName = typeof m.name === "string" && m.name && m.name !== id ? m.name : id
  const entry = {
    id,
    name: displayName,
    limit: limit ? limit : undefined,
    reasoning,
    tool_call: true,
    modalities: { input: ["text"] },
    variants,
    ...(tiers ? { serviceTiers: tiers } : {}),
  }
  return wireEntry(entry, { apiId: id, name: displayName, baseUrl, npm, reasoning })
}

// wireEntry builds magpie's internal model shape: id/name/api plus top-level
// reasoning/tool_call/limit/variants and capabilities mirror.
function wireEntry(entry, { apiId, name, baseUrl, npm, reasoning = true } = {}) {
  const id = apiId ?? entry.id
  const out = {
    ...entry,
    id,
    name: name ?? entry.name,
    providerID: entry.providerID,
    api: { id, url: baseUrl, npm },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: npm !== CHAT,
      toolcall: entry.tool_call !== false,
      input: { text: true, image: npm !== CHAT },
      output: { text: true },
    },
    variants: entry.variants ?? {},
  }
  if (entry.limit === undefined) delete out.limit
  return out
}

function placeholderModel(base) {
  return {
    id: PLACEHOLDER,
    name: PLACEHOLDER,
    api: { npm: CHAT, url: base ? base + "/v1" : "https://example.com/v1" },
  }
}

// ---- HTTP helpers -----------------------------------------------------------

async function readJson(res) {
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// httpJson is one JSON request. A non-2xx reply becomes an Error carrying the
// site's own message; a 401 that means the credential was refused gets
// signIn = "expired" when markSignIn is set.
async function httpJson(base, path, { token, userId, body, method = "GET", headers = {}, markSignIn = true } = {}) {
  const h = { Accept: "application/json", ...headers }
  if (token) h.Authorization = `Bearer ${token}`
  // some New API builds also want the numeric owner id of the token
  if (userId !== undefined && userId !== null && String(userId).trim() !== "") h["New-Api-User"] = String(userId)
  let payload
  if (body !== undefined) {
    h["Content-Type"] = "application/json"
    payload = JSON.stringify(body)
  }
  const res = await fetch(base + path, { method, headers: h, body: payload, signal: AbortSignal.timeout(TIMEOUT_MS) })
  const data = await readJson(res)
  if (!res.ok) {
    const why = data?.error?.message ?? data?.message ?? data?.error ?? (res.statusText || `HTTP ${res.status}`)
    const err = new Error(`${res.status} ${String(why).slice(0, 200)}`)
    if (markSignIn && res.status === 401) err.signIn = "expired"
    throw err
  }
  if (data === undefined) throw new Error(`${path}: not JSON`)
  // New API's envelope is {success, message, data}; success:false is an error
  // even with a 200 status.
  if (data && typeof data === "object" && data.success === false) {
    const err = new Error(String(data.message ?? data.error ?? "request failed").slice(0, 200))
    if (markSignIn && res.status === 401) err.signIn = "expired"
    throw err
  }
  return data
}

// fetchModels is what GET /v1/models lists for a relay key. New API answers in
// OpenAI's shape ({data:[{id, …}]}); an Anthropic shape or a bare array is
// accepted too.
async function fetchModels(base, key, headers = {}) {
  const out = {}
  const seen = new Set()
  let path = "/v1/models"
  for (let page = 0; path; page++) {
    if (page >= 50 || seen.has(path)) throw new Error("模型分页无效或次数过多")
    seen.add(path)
    const res = await fetch(base + path, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const body = await readJson(res)
    if (!res.ok) {
      const why = body?.error?.message ?? body?.message ?? res.statusText ?? `HTTP ${res.status}`
      const err = new Error(`${res.status} ${String(why).slice(0, 200)}`)
      if (res.status === 401) err.signIn = "expired"
      throw err
    }
    const list = Array.isArray(body)
      ? body
      : Array.isArray(body?.data)
        ? body.data
        : Array.isArray(body?.models)
          ? body.models
          : null
    if (!list) throw new Error("model list is not an array")
    for (const item of list) {
      const id = typeof item === "string" ? item : item?.id
      if (typeof id !== "string" || !id) continue
      out[id] = typeof item === "string" ? { id } : { ...item, id }
    }
    // Follow `next` pagination when the gateway provides it (same-origin only).
    let next = typeof body?.next === "string" && body.next ? body.next : ""
    if (!next) break
    try {
      const resolved = new URL(next, base + "/v1/")
      const configured = new URL(base + "/v1")
      if (resolved.origin !== configured.origin) break
      path = resolved.pathname + resolved.search
    } catch {
      break
    }
  }
  return out
}

function balanceTokenOf(auth) {
  const v = auth?.metadata?.balanceToken ?? auth?.metadata?.accessToken
  return typeof v === "string" && v.trim() ? v.trim() : ""
}

function savedUserId(auth) {
  const v = auth?.metadata?.userId
  return v === undefined || v === null || String(v).trim() === "" ? undefined : v
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const money = (v) => "$" + (Math.round(v * 100) / 100).toFixed(2)
const pct = (used, limit) => (limit > 0 ? (100 * used) / limit : used > 0 ? 100 : 0)

function iso(v) {
  if (typeof v === "string" && v.trim()) {
    const parsed = Date.parse(v)
    return Number.isFinite(parsed) && parsed > 0 ? new Date(parsed).toISOString() : undefined
  }
  const n = num(v)
  if (n === undefined || n <= 0) return undefined
  return new Date(n > 1e12 ? n : n * 1000).toISOString()
}

// label is how magpie names the account: the name given at sign-in, else
// the site's host and the end of the key, so keys on different sites (or
// two on one site) tell apart.
function label(auth, base) {
  if (typeof auth?.accountId === "string" && auth.accountId) return auth.accountId
  const given = typeof auth?.metadata?.name === "string" ? auth.metadata.name.trim().slice(0, 60) : ""
  if (given) return given
  const key = typeof auth?.key === "string" ? auth.key : ""
  const tail = key ? " …" + key.slice(-4) + " [" + fingerprint(base, key).slice(0, 8) + "]" : ""
  return base ? hostOf(base) + tail : ""
}

async function named(client, id, auth, base) {
  const name = label(auth, base)
  if (!name || auth.accountId === name || typeof client?.auth?.set !== "function") return
  try {
    await client.auth.set({ path: { id }, body: { ...auth, accountId: name } })
  } catch {}
}

// ---- NewAPI usage / check-in ------------------------------------------------

// NewAPI usageOf builds magpie's usage from the site's own replies.
async function newapiUsageOf(auth, base) {
  const token = balanceTokenOf(auth)
  if (!token) return { windows: [] }
  const status = (await httpJson(base, "/api/status", { markSignIn: false }))?.data ?? {}
  const perUnit = num(status.quota_per_unit) > 0 ? status.quota_per_unit : 500000
  const rawSymbol = typeof status.custom_currency_symbol === "string" ? status.custom_currency_symbol : ""
  // "¤" is New API's generic placeholder; a plain "$" reads better than it
  const symbol = rawSymbol && rawSymbol !== "¤" ? rawSymbol : "$"
  // moneyOf formats a currency amount (already normalized); amounts that come
  // in quota units are normalized by quotaMoneyOf first.
  const quotaMoneyOf = (units) => symbol + (Math.round((units / perUnit) * 100) / 100).toFixed(2)
  const moneyOf = (value) => symbol + (Math.round((value * 100) / 100).toFixed(2))

  // the optional access token (metadata.balanceToken) reads the dashboard; the
  // relay key (auth.key) only serves models and cannot read the console API
  const userId = savedUserId(auth)
  const self = (await httpJson(base, "/api/user/self", { token, userId }))?.data ?? {}
  let active = []
  let all = []
  try {
    const s = (await httpJson(base, "/api/subscription/self", { token, userId }))?.data ?? {}
    if (Array.isArray(s.subscriptions)) active = s.subscriptions
    if (Array.isArray(s.all_subscriptions)) all = s.all_subscriptions
  } catch {}
  let plans = []
  try {
    const p = (await httpJson(base, "/api/subscription/plans", { token, userId }))?.data
    if (Array.isArray(p)) plans = p
  } catch {}

  const planTitle = {}
  for (const p of plans) if (p && p.id !== undefined) planTitle[p.id] = p.title || p.subtitle || ""

  const now = Date.now()
  const isLive = (sub) => {
    if (!sub || sub.status !== "active") return false
    const end = iso(sub.end_time)
    return end === undefined ? true : Date.parse(end) > now
  }
  let subs = active.filter((e) => isLive(e?.subscription ?? e))
  if (!subs.length) subs = all.filter((e) => isLive(e?.subscription ?? e))

  const out = {
    user: self.username || self.display_name || self.email || undefined,
    windows: [],
  }
  if (num(self.quota) !== undefined) out.balance = quotaMoneyOf(self.quota)

  const titles = []
  let until
  for (const entry of subs) {
    const sub = entry?.subscription ?? entry
    if (!sub) continue
    // Some builds keep the fields on the entry itself; others nest them.
    const pick = (...names) => {
      for (const name of names) {
        const v = sub[name] ?? entry?.[name]
        if (num(v) !== undefined) return v
      }
      return undefined
    }
    const total = num(pick("amount_total", "amountTotal", "total_amount", "quota_total", "total")) ?? 0
    const used = num(pick("amount_used", "amountUsed", "used_amount", "quota_used", "used")) ?? 0
    // New API stores subscription amounts in quota units (quota_per_unit);
    // some builds return already-normalized currency values instead.
    const scale = (v) => (v > 0 && perUnit > 1 && v >= perUnit ? v / perUnit : v)
    const name = planTitle[sub.plan_id] || "Subscription"
    titles.push(name)
    if (total > 0) {
      const usedMoney = scale(used)
      const totalMoney = scale(total)
      out.windows.push({
        name,
        used: pct(usedMoney, totalMoney),
        amount: usedMoney,
        limit: totalMoney,
        display: `${moneyOf(usedMoney)} / ${moneyOf(totalMoney)}`,
        ...(iso(sub.next_reset_time) ? { resetsAt: iso(sub.next_reset_time) } : {}),
      })
    } else {
      out.windows.push({ name, used: 0, display: "Unlimited" })
    }
    const end = iso(sub.end_time ?? entry?.end_time)
    if (end && (!until || Date.parse(end) < Date.parse(until))) until = end
  }
  if (titles.length) out.plan = [...new Set(titles)].join(", ")
  else if (typeof self.group === "string" && self.group) out.plan = self.group
  if (until) out.until = until

  // Wallet balance: report a value window so magpie can rank known balances.
  if (num(self.quota) !== undefined) {
    const balance = Math.round((self.quota / perUnit) * 100) / 100
    const used = num(self.used_quota) !== undefined ? Math.round((self.used_quota / perUnit) * 100) / 100 : 0
    if (balance + used > 0) {
      out.windows.push({
        name: "额度",
        used: pct(used, balance + used),
        amount: used,
        limit: Math.round((balance + used) * 100) / 100,
        display: `${moneyOf(used)} / ${moneyOf(balance + used)}`,
      })
    }
  }
  return out
}

// NewAPI daily check-in: GET /api/user/checkin?month=YYYY-MM (status),
// POST /api/user/checkin (claim). Only standard check-in; CAPTCHA is reported
// to the user, never solved.
function newapiCheckinData(state) {
  const data = state?.data ?? {}
  const stats = data.stats ?? {}
  const records = Array.isArray(stats.records)
    ? stats.records
    : Array.isArray(data.records)
      ? data.records
      : Array.isArray(data.checkins)
        ? data.checkins
        : []
  const today = beijingClock().day
  const hit = records.find((r) => String(r?.checkin_date ?? r?.date ?? "").startsWith(today))
  const checked = stats.checked_in_today === true || data.checked_in_today === true ||
    data.today_checked === true || Boolean(hit)
  const amount = Number(data.amount ?? data.today_reward ?? stats.today_reward ?? hit?.quota_awarded)
  const streak = Number(stats.consecutive_days ?? data.consecutive_days ?? data.streak)
  return {
    status: data,
    enabled: data.enabled !== false && data.checkin_enabled !== false,
    checkedIn: checked,
    amount: Number.isFinite(amount) ? amount : undefined,
    streak: Number.isFinite(streak) ? streak : undefined,
    until: nextBeijingMidnight(),
  }
}

async function newapiCheckin(input, auth, base, ua) {
  const token = balanceTokenOf(auth)
  const userId = savedUserId(auth)
  if (!token) {
    return {
      outcome: "ineligible",
      message: "该账号没有系统访问令牌，无法读取余额与自动签到；请在登录时填写 System access token。",
    }
  }
  const headers = { "user-agent": ua }
  let state
  try {
    state = await httpJson(base, `/api/user/checkin?month=${beijingClock().day.slice(0, 7)}`, {
      token,
      userId,
      headers,
      markSignIn: false,
    })
  } catch (err) {
    const message = String(err?.message ?? err)
    if (/401/.test(message)) return { outcome: "failed", message: "系统访问令牌已失效，请重新登录" }
    return { outcome: "failed", message: `读取签到状态失败：${message}` }
  }
  const summary = newapiCheckinData(state)
  if (!summary.enabled) return { outcome: "inactive", message: "站点当前没有开启每日签到" }
  if (summary.checkedIn) {
    return {
      outcome: "done",
      ...(summary.streak !== undefined ? { streak: summary.streak } : {}),
      until: summary.until,
      message: `今天已签到${summary.streak !== undefined ? `，连续 ${summary.streak} 天` : ""}`,
    }
  }
  let claim
  try {
    claim = await httpJson(base, "/api/user/checkin", { method: "POST", token, userId, headers, body: {} })
  } catch (err) {
    const message = String(err?.message ?? err)
    if (/已签|already|重复/i.test(message)) {
      return { outcome: "done", until: summary.until, message: "今天已经签过到了" }
    }
    return { outcome: "failed", message: `签到失败：${message}` }
  }
  const data = claim?.data ?? {}
  const reward = Number(data.quota_awarded ?? data.checkin_reward ?? data.bonus_awarded ?? data.amount)
  return {
    outcome: "claimed",
    ...(Number.isFinite(reward) ? { credit: reward } : {}),
    until: summary.until,
    message: `签到成功${Number.isFinite(reward) ? `，获得 ${reward} 额度` : ""}`,
  }
}

// ---- Sub2API usage ----------------------------------------------------------

const SPANS = { "5h": ["5 hours", 5 * 60 * 60 * 1000], "1d": ["24 hours", DAY], "7d": ["7 days", 7 * DAY] }

function win(name, used, limit, extra = {}) {
  return { name, used: pct(used, limit), amount: used, limit, display: money(used) + " / " + money(limit), ...extra }
}

// fromUsage is magpie's usage from /v1/usage's reply, one of three:
//   - "quota_limited": the key has its own quota or rate limits;
//   - a subscription group: its day, week and month windows;
//   - a balance group: the wallet, shown as a value window.
function sub2apiFromUsage(u) {
  if (u?.mode === "quota_limited") {
    const out = { plan: "API key limits", windows: [] }
    const q = u.quota
    if (q && num(q.limit) > 0) out.windows.push(win("Key quota", num(q.used) ?? 0, q.limit))
    for (const r of Array.isArray(u.rate_limits) ? u.rate_limits : []) {
      const limit = num(r?.limit)
      if (!(limit > 0)) continue
      const [name, span] = SPANS[r.window] ?? [String(r.window ?? "Window"), undefined]
      out.windows.push(win(name, num(r.used) ?? 0, limit, {
        ...(r.reset_at ? { resetsAt: r.reset_at } : {}),
        ...(span ? { span } : {}),
      }))
    }
    if (u.expires_at) out.until = u.expires_at
    if (u.status === "quota_exhausted") out.error = "密钥额度已用尽"
    else if (u.status === "expired") out.error = "密钥已过期"
    return out
  }

  const plan = typeof u?.planName === "string" && u.planName ? u.planName : undefined
  const s = u?.subscription
  if (s && typeof s === "object") {
    const out = { plan, windows: [] }
    const winOf = (name, used, limit, reset, start, span) => {
      if (!(limit > 0)) return
      const resetsAt = iso(reset) ?? (num(start) ? iso(num(start) + span) : undefined)
      out.windows.push({
        name,
        used: pct(used, limit),
        amount: used,
        limit,
        display: `${money(used)} / ${money(limit)}`,
        ...(resetsAt ? { resetsAt } : {}),
      })
    }
    const dayUsed = num(s.daily_usage_usd) ?? num(s.daily_used) ?? 0
    const weekUsed = num(s.weekly_usage_usd) ?? num(s.weekly_used) ?? 0
    const monthUsed = num(s.monthly_usage_usd) ?? num(s.monthly_used) ?? 0
    const dayLimit = num(s.daily_limit_usd) ?? num(s.daily_limit)
    const weekLimit = num(s.weekly_limit_usd) ?? num(s.weekly_limit)
    const monthLimit = num(s.monthly_limit_usd) ?? num(s.monthly_limit)
    if (dayLimit) winOf("每日额度", dayUsed, dayLimit, s.daily_reset_at, s.daily_window_start, DAY)
    if (weekLimit) winOf("每周额度", weekUsed, weekLimit, s.weekly_reset_at, s.weekly_window_start, 7 * DAY)
    if (monthLimit) winOf("每月额度", monthUsed, monthLimit, s.monthly_reset_at, s.monthly_window_start, 30 * DAY)
    if (iso(s.expires_at)) out.until = iso(s.expires_at)
    else if (iso(s.end_time)) out.until = iso(s.end_time)
    return out
  }

  // balance group: the wallet has no cap, but report a value window so magpie
  // can rank known balances; top-level balance carries the wallet value.
  const out = { plan, windows: [] }
  const balance = num(u?.balance) ?? num(u?.remaining)
  const spent = num(u?.usage?.total?.actual_cost) ?? num(u?.usage?.total?.cost) ?? 0
  if (balance !== undefined) out.balance = money(balance)
  if (balance !== undefined && balance + spent > 0) {
    out.windows.push({
      name: "额度",
      used: pct(spent, balance + spent),
      amount: spent,
      limit: balance + spent,
      display: `${money(spent)} / ${money(balance + spent)}`,
    })
  }
  return out
}

async function sub2apiUsageOf(auth, base) {
  const res = await fetch(base + "/v1/usage", {
    headers: { accept: "application/json", authorization: `Bearer ${auth.key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const body = await readJson(res)
  if (!res.ok) {
    const err = new Error(`Sub2API 接口返回 HTTP ${res.status}`)
    if (res.status === 401) err.signIn = "expired"
    throw err
  }
  if (!body || typeof body !== "object") throw new Error("Sub2API 接口响应不是 JSON")
  return sub2apiFromUsage(body)
}

// ---- provider factory -------------------------------------------------------

function hooks(client, id, site, options, kind) {
  const baseOf = (auth) => site?.base ?? root(auth?.metadata?.baseURL)
  const uaOf = (options) => {
    const override = typeof options?.userAgent === "string" && options.userAgent.trim() ? options.userAgent.trim() : ""
    return override || DEFAULT_UA
  }

  const authHook = {
    provider: id,
    async loader(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== "api" || !auth.key) return {}
      const base = baseOf(auth)
      if (!base) return {}
      await named(client, id, auth, base)
      const ua = uaOf(options)
      return {
        baseURL: base + "/v1",
        apiKey: auth.key,
        async fetch(input, init) {
          const url = new URL(input instanceof Request ? input.url : String(input), base + "/v1/")
          const configured = new URL(base + "/v1")
          if (url.origin !== configured.origin) {
            throw new Error("Refusing to send gateway credentials outside this account's API endpoint")
          }
          const headers = new Headers(input instanceof Request ? input.headers : undefined)
          new Headers(init?.headers).forEach((value, name) => headers.set(name, value))
          headers.set("authorization", `Bearer ${auth.key}`)
          if (/\/messages(?:[/?#]|$)/.test(url.pathname) || headers.has("x-api-key")) {
            headers.set("x-api-key", auth.key)
          }
          const requested = String(headers.get("user-agent") ?? "").trim()
          if (!requested || /^magpie(?:[/-]|$)/i.test(requested)) headers.set("user-agent", ua)
          // GPT/Codex models on relay sites often require the current Codex CLI
          // identity; Claude models keep the caller's UA (native client).
          const body = init?.body ?? undefined
          let model = ""
          let promptCacheKey = ""
          if (typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
            try {
              const text = typeof body === "string" ? body : new TextDecoder().decode(body)
              const parsed = JSON.parse(text)
              model = String(parsed?.model ?? "").toLowerCase()
              promptCacheKey = typeof parsed?.prompt_cache_key === "string" ? parsed.prompt_cache_key.trim() : ""
              if ((model.startsWith("gpt-") || model.startsWith("codex-")) && !/^codex_cli_rs\//i.test(headers.get("user-agent") ?? "")) {
                headers.set("user-agent", CODEX_UA)
              }
            } catch {}
          }
          // Sub2API sites restricted to official Codex clients gate on the
          // conversation identity headers; fill missing ones stably per account.
          if ((model.startsWith("gpt-") || model.startsWith("codex-")) && /\/responses(?:[?#]|$)/.test(url.pathname)) {
            const given = String(headers.get("session-id") ?? headers.get("session_id") ?? "").trim()
            const conversation = String(headers.get("x-session-id") ?? headers.get("x-opencode-session") ?? "").trim()
            const sessionId = given || promptCacheKey || stableUUID(base, auth.key, conversation || model)
            if (!headers.has("session-id")) headers.set("session-id", sessionId)
            if (!headers.has("thread-id")) headers.set("thread-id", sessionId)
            if (!headers.has("x-codex-window-id")) headers.set("x-codex-window-id", stableUUID(base, auth.key, "window"))
            if (!headers.has("x-codex-installation-id")) {
              headers.set("x-codex-installation-id", stableUUID(base, auth.key, "install"))
            }
          }
          if (input instanceof Request && !init) {
            return fetch(new Request(url, input), { headers })
          }
          return fetch(url.href, { ...init, headers })
        },
      }
    },
    methods: [],
    async usage(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== "api" || !auth.key) return { error: "未登录", windows: [] }
      const base = baseOf(auth)
      if (!base) return { error: "该账号没有保存网关地址，请重新登录", windows: [] }
      await named(client, id, auth, base)
      const user = label(auth, base)
      try {
        if (kind === "newapi") {
          const usage = { user, ...(await newapiUsageOf(auth, base)) }
          if (balanceTokenOf(auth)) {
            try {
              const today = beijingClock().day
              const state = await httpJson(base, `/api/user/checkin?month=${today.slice(0, 7)}`, {
                token: balanceTokenOf(auth),
                userId: savedUserId(auth),
                headers: { "user-agent": uaOf(options) },
                markSignIn: false,
              })
              const summary = newapiCheckinData(state)
              if (summary.enabled) {
                usage.windows.push({
                  name: "每日签到",
                  display: summary.checkedIn
                    ? `今日已签到${summary.streak !== undefined ? ` · 连续 ${summary.streak} 天` : ""}`
                    : `今日可签到${summary.amount !== undefined ? ` · 奖励 ${summary.amount}` : ""}`,
                  resetsAt: summary.until,
                  aside: true,
                })
              }
            } catch {}
          }
          return usage
        }
        if (kind === "sub2api") {
          return { user, ...(await sub2apiUsageOf(auth, base)) }
        }
        // Plain OpenAI-compatible gateways: use /v1/models to report the key
        // works; there is no portable balance endpoint.
        await fetchModels(base, auth.key)
        return { user, windows: [] }
      } catch (e) {
        return { user, error: String(e?.message ?? e), windows: [], ...(e?.signIn ? { signIn: e.signIn } : {}) }
      }
    },
  }

  if (kind === "newapi") {
    authHook.checkin = async (getAuth) => {
      const auth = await getAuth()
      if (auth?.type !== "api" || !auth.key) return { outcome: "failed", message: "账号未登录" }
      const base = baseOf(auth)
      if (!base) return { outcome: "failed", message: "该账号没有保存网关地址，请重新登录" }
      const ua = uaOf(options)
      // Also surface the check-in status on the usage card.
      return newapiCheckin(null, auth, base, ua)
    }
  }

  const prompts = site?.base
    ? []
    : [
        {
          type: "text",
          key: "baseURL",
          message: kind === "sub2api" ? "Sub2API Base URL" : kind === "newapi" ? "New API address" : "OpenAI-compatible Base URL",
          placeholder: "https://api.example.com",
          validate: checkURL,
        },
      ]

  const apiKeyPrompt = { type: "password", key: "apiKey", message: "API key (sk-…)", placeholder: "sk-…" }
  const newapiExtraPrompts = [
    {
      type: "password",
      key: "accessToken",
      message: "System access token for balance / subscription (optional)",
      placeholder: "nap_… or a legacy token; empty skips balance",
    },
    {
      type: "text",
      key: "userId",
      message: "User id (only needed for a legacy access token)",
      placeholder: "e.g. 42",
      condition: (i) => !!(i?.accessToken && i.accessToken.trim()),
    },
  ]

  authHook.methods.push({
    type: "oauth",
    label: site ? `${site.name} API key` : kind === "newapi" ? "New API API key" : kind === "sub2api" ? "sub2api API key" : "OpenAI-compatible API key",
    prompts: [...prompts, apiKeyPrompt, ...(kind === "newapi" ? newapiExtraPrompts : [])],
    async authorize(inputs) {
      return {
        url: "",
        instructions: "",
        method: "auto",
        async callback() {
          const base = site?.base ?? root(inputs?.baseURL)
          if (!base) return { type: "failed", error: "No gateway address given" }
          const bad = checkURL(base)
          if (bad) return { type: "failed", error: bad }
          const apiKey = String(inputs?.apiKey ?? "").trim()
          if (!apiKey) return { type: "failed", error: "No API key given" }
          const accessToken = String(inputs?.accessToken ?? "").trim()
          const userId = String(inputs?.userId ?? "").trim() || undefined

          // validate the relay key by listing its models
          try {
            await fetchModels(base, apiKey)
          } catch (e) {
            return { type: "failed", error: `The API key did not work: ${String(e?.message ?? e).slice(0, 300)}` }
          }
          // validate the optional balance token against the dashboard
          let user
          if (accessToken && kind === "newapi") {
            try {
              user = (await httpJson(base, "/api/user/self", { token: accessToken, userId, markSignIn: false }))?.data
            } catch (e) {
              return { type: "failed", error: `The access token did not work: ${String(e?.message ?? e).slice(0, 300)}` }
            }
          }
          const metadata = {
            baseURL: site?.base ? undefined : base,
            balanceToken: accessToken || undefined,
            userId,
          }
          // Prefer the dashboard email/username so each account row shows the
          // signed-in identity (like the fixed site providers); fall back to
          // host + key tail when no dashboard token was given.
          const name = user?.email || user?.username || user?.display_name ||
            hostOf(base) + " …" + apiKey.slice(-4)
          return { type: "success", key: apiKey, metadata, accountId: name }
        },
      }
    },
  })

  return {
    async config(config) {
      config.provider ??= {}
      const was = config.provider[id] ?? {}
      const kept = Object.fromEntries(Object.entries(was.models ?? {}).filter(([k]) => k !== PLACEHOLDER))
      config.provider[id] = {
        ...was,
        name: site?.name ?? (kind === "newapi" ? "New API" : kind === "sub2api" ? "Sub2API" : "OpenAI Gateway"),
        npm: was.npm || CHAT,
        models: Object.keys(kept).length ? kept : { [PLACEHOLDER]: placeholderModel(baseOf({})) },
      }
    },
    auth: authHook,
    provider: {
      id,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "api" || !auth.key) return fallbackModels(provider?.models ?? {})
        const base = baseOf(auth)
        if (!base) return fallbackModels(provider?.models ?? {})
        await named(client, id, auth, base)
        try {
          const listed = await fetchModels(base, auth.key)
          if (!listed || !Object.keys(listed).length) return fallbackModels(provider?.models ?? {})
          const out = {}
          delete provider?.models?.[PLACEHOLDER]
          for (const m of Object.values(listed)) {
            if (!isChatModel(m)) continue
            if (!modelAllowed(m.id, site?.models, site?.exclude)) continue
            out[m.id] = runtimeModel(m, base + "/v1", id, provider?.models?.[m.id])
            out[m.id].providerID = id
          }
          return out
        } catch (e) {
          if (e?.signIn) throw e
          return fallbackModels(provider?.models ?? {})
        }
      },
    },
  }
}

function fallbackModels(models) {
  const out = {}
  for (const [id, model] of Object.entries(models ?? {})) {
    if (id === PLACEHOLDER) continue
    out[id] = model
  }
  return out
}

function offered(sites, i) {
  return sites[i] ?? sites[0] ?? null
}

function providerFor(client, sites, i, kind, options = {}) {
  const site = offered(sites, i)
  if (site) {
    return hooks(client, site.id, site, options, kind)
  }
  const fallbackId = kind === "newapi" ? "newapi" : kind === "sub2api" ? "sub2api" : "openai-gateway"
  return hooks(client, fallbackId, undefined, options, kind)
}

// Each exported function is called as a plugin by magpie, so only the plugins
// and their site slots are exported.
export const NewapiPlugin = ({ client } = {}, options) =>
  providerFor(client, sitesOf(options, false, "newapi"), 0, "newapi", options)
export const Sub2apiPlugin = ({ client } = {}, options) =>
  providerFor(client, sitesOf(options, false, "sub2api"), 0, "sub2api", options)
export const OpenAIGatewayPlugin = ({ client } = {}, options) =>
  providerFor(client, sitesOf(options, false, "openai"), 0, "openai", options)

const slot = (kind, i) => async ({ client } = {}, options) => {
  const id = kind === "newapi" ? "newapi" : kind === "sub2api" ? "sub2api" : "openai-gateway"
  const list = sitesOf(options, i === 0, kind)
  const site = list[i] ?? list[0]
  if (!site) return hooks(client, id, undefined, options, kind)
  return hooks(client, site.id, site, options, kind)
}

export const NewapiSite1 = slot("newapi", 0)
export const NewapiSite2 = slot("newapi", 1)
export const NewapiSite3 = slot("newapi", 2)
export const NewapiSite4 = slot("newapi", 3)
export const NewapiSite5 = slot("newapi", 4)
export const NewapiSite6 = slot("newapi", 5)
export const NewapiSite7 = slot("newapi", 6)
export const NewapiSite8 = slot("newapi", 7)

export const Sub2apiSite1 = slot("sub2api", 0)
export const Sub2apiSite2 = slot("sub2api", 1)
export const Sub2apiSite3 = slot("sub2api", 2)
export const Sub2apiSite4 = slot("sub2api", 3)
export const Sub2apiSite5 = slot("sub2api", 4)
export const Sub2apiSite6 = slot("sub2api", 5)
export const Sub2apiSite7 = slot("sub2api", 6)
export const Sub2apiSite8 = slot("sub2api", 7)

export const OpenAIGatewaySite1 = slot("openai", 0)
export const OpenAIGatewaySite2 = slot("openai", 1)
export const OpenAIGatewaySite3 = slot("openai", 2)
export const OpenAIGatewaySite4 = slot("openai", 3)
export const OpenAIGatewaySite5 = slot("openai", 4)
export const OpenAIGatewaySite6 = slot("openai", 5)
export const OpenAIGatewaySite7 = slot("openai", 6)
export const OpenAIGatewaySite8 = slot("openai", 7)

export const _internal = {
  root,
  checkURL,
  hostOf,
  slug,
  sitesOf,
  modelAllowed,
  npmOf,
  isChatModel,
  runtimeModel,
  fetchModels,
  newapiUsageOf,
  sub2apiFromUsage,
  newapiCheckinData,
  label,
  PLACEHOLDER,
}
