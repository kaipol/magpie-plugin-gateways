# Changelog

## 0.19.0 (2026-12-26)

### Fixed

- **修复 Pirten 第三种硬上限「当前会话上下文已接近 250K 上限」导致 400 及 key 被误休息 15 分钟的问题**：无损 JSON 折叠原先只在 80 模型轮触发且不减少 token 数，大工具输出会话在达到 80 轮前输入就涨到约 245K（缓存+新增）触发上游 400；上游文案含「上限」又被 Magpie 误判为「额度用尽」让 key 休息 15 分钟。
  - 新增 `enforcePirtenTokenBudget` 高低水位 token 预算保护（选项 `pirtenMaxInputTokens` 默认 `170000`，目标水位 72%）：超过水位即折入有界检查点（`user` 原文全部保留、归档工具输出截取头尾各 400 字符、剥离归档旧 `encrypted_content` 与内联 base64、原生尾部模型轮上限 40 轮），未超高水位不改写且归档行字节稳定。
  - 识别 250K 上下文上限报错后自动收紧该会话本地预算（2 小时学习缓存）、进一步缩减归档体积并换新会话别名静默重试最多 2 次；仍失败返回 503 `pirten_context_boundary`（不含 `上限`/`额度`/`limit`/`quota`），不再触发 Magpie `failQuota` 休息 key。
  - Pirten 模型声明的 `context` / `input` 上限从 `250000` 调低到 `200000`，让客户端更早触发自身自动压缩（压缩请求由中间件改道 `compactModel` 执行）。


## 0.18.0 (2026-12-26)

### Added

- **Pirten 双上限长会话续跑 `sessionContinuity`（默认开启，Pirten 专属）**：
  - 针对 `本会话累计调用已达 N 次上限`（400/429/SSE `response.failed`）：新增 `SessionAliasPool` 会话别名轮换（`session_id`/`x-session-id`/`prompt_cache_key` 及已有会话头同步替换，**不改动原始历史与工具记录**），每 90 次请求主动轮换一次；撞限时零输出换别名静默重试最多 2 次，并发撞限去重共用同一新别名。
  - 针对 `当前会话已达 N 轮上限`（400，上游按历史轨迹关联）：新增无损 JSON 检查点折叠（`pirten-continuity.mjs`），80 个可见模型轮触发、固定步长折叠 66 轮、保留最近 14 个原生模型轮，旧历史以 JSONL 原文记录无损写入检查点（不摘要、不截断，仅剥离归档旧 `encrypted_content` 并提取图片/文件为附件索引），固定步长保证相邻轮检查点字节级不变以命中前缀缓存。若上游仍报轮次上限，再做一次保留最近 4 轮的应急折叠重试。
  - 重试均失败时返回干净的 HTTP 503（`pirten_call_boundary` / `pirten_turn_boundary`，文案避开配额关键词）供 Magpie 路由切换下一账号/成员，而不是把上游 400/429 交给路由导致不换号或直接休息 15 分钟。绕过中间件直达 loader 的压缩请求兜底状态码同样改为 503 `pirten_compaction_blocked`。
  - 设置 `sessionContinuity: false` 可关闭续跑恢复纯原样透传。

### Fixed

- **修复全局 `preserveHistory: true` 误关星驰/AGI/KEY RUO 历史打包的问题**：Magpie 会把 `package.json.magpie.options` 默认值物化进插件全局 `options`，此前非 Pirten 站点在 `preserveHistory: true` 下会被连带关闭 `historyPacking` 与 `routeAwayLongSessions`。现在 `preserveHistory` 与 `sessionContinuity` 严格按站点配置作用域生效，并从 `package.json.magpie.options` 移除这两项全局默认键（可手动添加覆盖）。


## 0.17.0 (2026-12-26)

### Added

- **Pirten 压缩请求改道（`compactModel`，默认 `qingxiang/gpt-6.1-sol`）**：通过 `magpie.middleware` 注册网关中间件（`pirten-compact.middleware.mjs`），在选供应商前把发往 Pirten 的压缩请求改写 `model` 改道到 `compactModel`（`provider/model`），由 Magpie 用备用供应商账号执行。支持通过插件选项修改备用模型；非法或指回 `pirten/` 的 `compactModel` 在本地 409 拒绝；设为 `"passthrough"` 可显式放行。严格区分新的压缩请求与历史回放中的旧 `type: "compaction"` 结果项，避免压缩后的普通对话被误改道。
- **loader 兜底拦截与检查点展开**：绕过中间件直达 Pirten loader 的压缩请求默认本地返回 400 `pirten_compaction_blocked`（不发上游）；压缩完成后的普通对话里若含 `type: "compaction"` 检查点项，自动展开为纯文本用户消息发给 Pirten。
- **Codex 交接钩子支持直连 Pirten**：新增 `--direct-pirten` 参数与选项 `codexHandoffDirectPirten`（默认关闭）；开启后允许模型为 `gpt-6.3-astra` 且 `session_meta.model_provider` 非 `magpie`（如直连 `free.pirten.com` 的 `OpenAI` provider）的会话触发 78 轮 / 180K tokens 交接，并按原 `modelProvider` 创建新线程。新增 `examples/codex-handoff-pirten-direct.hooks.json` 示例。

### Changed

- **Pirten 模型上下文声明改为官方 250K 上限**：`limit` 设为 `{ context: 250000, input: 250000, output: 128000 }`（config 与 models 钩子均生效），不再沿用 1,050,000 通用窗口。
- **Pirten 不再提供 `ultra` 档位并过滤子代理工具**：`variants` 去掉 `ultra`（保留 `max` 与 `persistent`），请求中的 `reasoning.effort: "ultra"` 降为 `max`（`dropUltra`），并从 `tools` 中移除常见多代理/子代理工具定义，避免 Codex `ultra` 派生子代理触发 Pirten 禁子代理规则。
- `preserveHistory` 与 `compactModel` 加入 `package.json.magpie.options` 编辑器默认值。


## 0.16.0 (2026-12-26)

### Changed

- **Pirten 默认改为保留原始会话（`preserveHistory: true`）**：不再默认提前打包历史、不再默认每 20 次工具调用切执行批次或轮换 `prompt_cache_key`/`session-id` 等标识，也不预拦截长会话转 502。上游报「会话累计调用已达 N 次上限」（含「当前会话」「单个会话」，429 或 400）或「会话已达 N 轮上限」时原样返回，不重排重试。
  - 原因：Pirten 按会话长度与真实工具使用考核账号通过率；早期把工具调用折叠成摘要文本和自动拆分会话的方案（上游已于提交 `811b5be` 移除）会丢失原始用户/工具结构，且让模型难以在上下文里准确自数已完成轮数，不利于「同一会话内连续完成 15~100 轮助手回复（含工具调用）」这类要求与通过率。
  - `batchSwitching` 改为所有站点默认关闭、独立 `batchSwitching: true` 显式开启（不再依赖 `historyPacking`）；Pirten 想恢复打包可将 `preserveHistory` 设为 `false`。

### Added

- 新增 Pirten 通过率暂停保护：上游 HTTP 403 报「通过率过低…暂停 API 调用」时，在本地按凭据缓存该 403 响应 2 分钟，冷却内直接返回本地副本、不再打上游（防宿主重连反复触发）；原响应仍原样返回给 Magpie。
- Pirten 的 `gpt-6.3-astra` 支持并保留 `ultra` 与 `persistent` 推理档位（`preserveUltra`），不再把 `ultra` 改写成 `max`；其他站点保持原规则。
- 轮次解析补充「当前会话累计调用已达 N 次上限」「单个会话累计调用已达 N 次上限」及「N 次调用上限」数字提取，并明确不误判「账号每日累计调用已达 N 次上限」「每分钟 N 轮上限」和普通 429 限流。

### Fixed

- 修复 `test/browser-isolation.test.mjs` 在 Windows 上因默认 5s 超时失败的问题（显式测试超时 30s，并给 `taskkill` 加 `windowsHide`）。


## 0.15.0 (2026-12-25)

### Added

- 新增 Pirten（`free.pirten.com`）独立供应商（`PirtenPlugin`）：无签到活动，接入 Sub2API 面板登录、API key、额度与模型列表；预设 80 轮模型上限。
- Codex 自动续接支持上下文阈值：从转录 `token_count` 读取 `last_token_usage` 与 `model_context_window`；Pirten 在 78 个用户回合或 180K tokens 时触发交接，原有站点仍按观察上限减 5 轮。
- Pirten 默认启用执行批次切换：每约 20 次工具调用把出站 `input` 改写为带批次编号的任务摘要 + 最近 10 对原生工具调用/返回，并确定性轮换 `prompt_cache_key`、`session-id`、`thread-id`、`x-client-request-id` 等会话标识；其他站点可用 `batchSwitching: true` 开启。
- 轮次解析新增“本会话累计调用已达 N 次上限”（`metric: "call"`）与“当前会话已达 N 轮上限”，命中后强制推进到下一执行批次重试一次。

### Changed

- 登录命令提示与网页令牌标签改为按供应商生成（`magpie plugin login <provider> 3`、过期提示使用实际供应商 id）；Xingchi API key 方式也补齐 prompts 与 authorize，与其他供应商一致。
- README、package 元数据与测试站点矩阵更新为 11 个固定供应商。


## 0.14.0 (2026-12-23)

### Added

- 新增 NewAPI / One API 聚合供应商（`NewapiPlugin` 与 `NewapiSite1`…`NewapiSite8`）：Base URL + API key 账号池、`/v1/models` 模型目录与推理档位、可选 System access token 读取钱包余额/订阅/每日签到（`/api/user/self`、`/api/subscription/*`、`/api/user/checkin`）。
- 新增 Sub2API 聚合供应商（`Sub2apiPlugin` 与 `Sub2apiSite1`…`Sub2apiSite8`）：`/v1/models` 模型目录、`/v1/usage` 套餐/配额限制/钱包余额、GPT/Codex 官方客户端身份与会话头兼容。
- 两类网关都支持 `sites` 选项：配置站点 id/名称/地址/模型过滤后，每个站点成为独立 provider（每类最多 8 个 slot），未配置时聚合到默认 `newapi` / `sub2api` 供应商；账号可跨 key、跨站点组成同一模型池由 Magpie 路由。
- `sites` 支持 `kind`（`newapi` 默认 / `sub2api`）与按类型分开放的 `newapiSites` / `sub2apiSites`，避免同一条目被多类 slot 误取。不同地址的网关各显示一行独立供应商；同一地址的多个账号合并到同一个 provider（重复条目忽略并提示），在该 provider 下再次登录即可。
- NewAPI provider 使用 New API 官方图标（`newapi-icon.mjs` 内嵌 SVG data URI），不再沿用插件的 Sub2API 图标。
- 新增 `test/gateways.test.mjs`（21 项）覆盖模型目录、登录校验、额度映射、NewAPI 签到、slot 站点、loader 凭据隔离、Codex 身份头与 NewAPI 图标。

## 0.13.1 (2026-12-19)

### Fixed

- 原 fork 的 issue/PR #2：所有钱包制站点（不止星驰）都构造带 `amount` / `limit` 的「额度」窗口（已用 = 累计消费，总量 = 余额 + 累计消费），避免非星驰站点被 magpie 判为「剩余额度未知」。
- 参考 PR #1 补齐面板 key 生命周期保护：主 key 从面板消失或被禁用时标记 `primaryKeyInvalid`、保留仍可用的分组 key，并在 loader 拒绝回落到失效主 key（503 `primary_key_unavailable`，`X-Magpie-Sign-In: kept/expired`）；usage 跳过网关读取并继续显示面板数据与 `signIn` 状态。
- 分组清单 / key 清单读取失败或结构异常时不再当作空账号清空路由，保留上次分组路由与模型映射，也不回落主 key。
- 未收录模型只采用上游明确给出的 token 限制字段，不再虚构 128000/32768 上下文/输出限制；`max_tokens` 不当作上下文窗口。
- 旧版 OpenCode UA（`< 2.4`）自动替换为默认 `opencode/2.5.0`，新增 `codex` UA 预设；缓冲流保留 `started` 状态，避免已有输出的流被当作零输出重试。

## 0.13.0 (2026-12-19)

### Changed

- npm 包名与 GitHub 仓库更名为 `magpie-plugin-gateways`（原 `magpie-plugin-xingchi`），并在 GitHub 仓库打上 `magpie-plugin` topic，以便 Magpie 将其作为仓库插件列出。

### Fixed

- AGI 改为启用对话轮次限制，并设置 105 个模型轮数的预设（上游实际提示“当前会话模型已回复 105 轮，达到上限”）：此前 AGI 被当作不限轮数站点，不压缩历史、也不学习轮次反馈，长会话会直接撞上游上限。现在与 KEY RUO 同口径提前打包、从 `invalid_request_error` 消息识别轮数并路由区分。
- GPT/Codex 模型（所有 `gpt-*` 与 `codex-*`，不再只限 `gpt-6.3-astra`）的 Responses 请求和工具能力探测统一使用当前 Codex CLI 身份：入站 UA 为 `codex_cli_rs/<版本>` 且不低于 `0.178.0` 时原样保留，否则改用 `codex_cli_rs/0.178.0`。此前 GPT-6.2 Sol 等模型仍以默认 `opencode/2.5.0` 发出，被星驰回 403「本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试」。这些路径不再回退成 OpenCode。
- ChatflowsAI / OmniAI 的 Sub2API `gateway_queue_full` 429（`Too many pending requests, please retry later`）改为零输出短退避重试：同一账号等待 1.5s / 3s / 5s 后重试（最多 3 次），重试用尽或已输出内容时原样返回 429 交给路由组；普通 429 限流不重试。
- 区分直连星驰与经 Magpie 转换的 Chat 请求，补充 `chat_completions_disabled` 的排障步骤（#19）。
- JSON 和 SSE 客户端拒绝共用文案识别，明确禁止无头批处理时不冒充其他客户端重试；被包装成 503 的未分组 key、专属余额不足和模型不可用错误不再触发瞬时故障恢复。
- 归档边界的对齐粒度从 5 条改成 15 条（新增 `repackQuantum` 选项，默认 15，上限为预算的 1/4）。真实 Claude Code 每轮约新增 3 个模型条目，5 条粒度下对齐点 1~2 轮就会被跨过，归档仍几乎每轮变化；实测 12 轮（每轮 +3 条）不同归档数从 12 降到 5。
- 归档不再每轮变化：模型预算的归档边界按 5 条对齐，连续 5 轮落在同一位置、归档字节完全相同（220→224 轮实测归档长度固定 17748 字符），只在跨过对齐位置时整体前移；重复的「当前请求」从归档之前移到归档与附件之后，不再让这条每轮必变的文本把上游前缀缓存在第二段就打断（issue #16）。
- 历史打包只在真正达到轮次上限时才做：此前提前 5 个位置就打包，此后每轮都重新打包，`input` 开头每轮变化导致上游前缀缓存永久失效（issue #11 / #16）。打包后保留 95 条原生调用，到下一次触顶前前缀保持不变。
- 默认 UA 从 `opencode/2.4.5` 提到 `opencode/2.5.0`：上游 2026-12-14 起拉黑这条固定 UA，白名单和版本号都满足仍回 403「仅支持最新交互式官方编程客户端」，导致所有走默认 UA 的模型请求失败；同一请求只换 `opencode/2.5.0`、`deepseek-harness/0.4.4` 或 `Cursor/1.0.3` 即返回 200。
- Responses 历史封装只排除已归档顶层 reasoning 的 `encrypted_content`，减少失去协议用途的密文文本输入；可见摘要、其他字段、用户及工具原文保持完整，近期原生推理密文与工具依赖保持不变。
- 两种旧归档格式在预算未知、轮数以内及再次封装时均能清理旧密文，保留重复请求段、附件编号与容器元数据；输入对象及本地会话保持不变。
- API key 自动 provisioning 和真实工具能力探测默认关闭；探测缓存持久化，跳过专属余额和高倍率分组。
- 无桌面浏览器时提供网页令牌登录指引。

### Compatibility

- 历史归档修复无需迁移；`historyPacking: false` 仍保持全部历史原样。新增的 key provisioning 与能力探测选项默认关闭。
- 封装仍受模型上下文容量约束；本修复处理归档密文带来的额外文本占用。

### Tests

- 新增 24 项单元及 loader 回归和 1 项探针离线契约，覆盖 JSON/SSE、字符串/二进制请求、限轮重试、缓存预封装、旧格式清理、附件、幂等及业务字段保护。
- 新增显式启用、有调用预算的合成真实接口探针 `probes/history-reasoning.mjs`，使用方法见 README。
