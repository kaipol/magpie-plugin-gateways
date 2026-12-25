# Changelog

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
