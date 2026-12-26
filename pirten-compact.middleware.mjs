// Magpie 网关中间件入口（moejs 引擎，运行在网关进程内，不是 Bun provider 插件入口）。
// 在选供应商之前（onRequest）把发往 Pirten 的压缩请求改道到 options.compactModel 指定的
// provider/model，由 Magpie 用该备用供应商自己的账号与模型转发。
import { compactMiddlewarePlan } from "./pirten-compact.mjs"

export function onRequest(body, ctx) {
  const path = ctx?.path ?? ""
  const plan = compactMiddlewarePlan(body, ctx, path)
  if (plan.type === "ignore") return
  if (plan.type === "reroute") return { ...body, model: plan.model }
  if (plan.type === "reject" && typeof ctx?.reject === "function") {
    return ctx.reject(plan.status, plan.message)
  }
  return { ...body, "x-pirten-compact-blocked": plan.message }
}
