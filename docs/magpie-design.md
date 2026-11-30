# 内置 Magpie provider

来源：用户要求 Paco 自带 Magpie、自动发现模型，且不同模型可以使用不同协议；用户提供的 CONNECT 截图和本地 `/`、`/v1/models` 查询确认网关支持 Messages、Responses、Chat Completions 和 Gemini。2026-10-03 用户决定配置只保留 API key，放在 API key 登录项中（决策 MG1）。

## 接入

- provider ID 为 `magpie`，随 Paco 加载，不需要 Manifest 中声明扩展，也不新增 `paco:magpie` 或修改 Manifest schema。
- 使用 Pi 的公开 native `Provider` 和 `registerProvider(provider)`，协议实现使用 pi-ai 公开的 lazy API。注册适用于 TUI、print/json/rpc、模型列表和隔离 Task worker。
- 网关地址固定为 `http://127.0.0.1:3425`。唯一配置是 API key：`/login` → API key → Magpie，存在 `<PACO_HOME>/state/auth.json`；`--api-key` 和其他 provider 一样，是选中模型的请求 key，不用于查询目录（查目录发生在选模型之前，用保存的 key）。没有 key 时用 `magpie`（loopback 网关接受任意 key）。没有配置文件，不读项目配置、Pi 配置或其他工具配置。
- 测试替换点：`PACO_TEST_MAGPIE_URL` 把地址换成本地假服务（我定的，参照 `PACO_TEST_CLIPBOARD_FILE`）。
- 不启动任何后台进程、定时器或 socket。

## 什么时候查询目录

2026-10-04 起按决策 MG2：Magpie 是普通的 provider 扩展，扩展里只有注册，没有任何"这次运行是否选了 Magpie"的判断。目录由 Pi 自己的刷新带进来。所有会选模型或列模型的启动路径（TUI、print/json/rpc、Task worker、`--list-models`）在选模型前调用同一个函数 `settleRegisteredProviders`（`src/provider-startup.ts`），它对**所有由扩展注册的 provider** 做两件事：

1. 等一次只读缓存的刷新，让 Pi 的认证状态和已保存的列表就位（dogfood D80）。
2. 不离线时再等一次允许联网的刷新，超时 5 秒（我定的）。Magpie 自己的目录请求超时仍是 2 秒。

| 情况 | 行为 |
|---|---|
| 网关在运行 | 每次启动请求一次目录，不管这次选的是哪个 provider |
| 网关没运行或没安装（连接被拒绝） | 不提示，用保存的列表。模型选择出现错误、会话没有模型、诊断明确提到该 provider，或未由 CLI/作用域选出模型且保存的默认 provider 是 magpie 时，加一行 `Warning: Model list refresh failed for magpie: Magpie is not running at …`，否则用户只会看到 `Unknown provider "magpie"`（硬规则：一个失败不能表现成另一个）。无关的模型警告不触发这条提示；CLI/作用域已经选出模型时不再看保存的默认 provider（D81）。这一条对所有扩展 provider 一样，按"连接被拒绝"判断，不按名字 |
| 其他失败（超时、HTTP 错误、目录格式不对） | 每次都警告：`Warning: Model list refresh failed for magpie: …; using its last saved model list, if any.`，继续用保存的列表 |
| 用保存的列表选中了 Magpie 的模型，但网关没运行 | 请求本身失败，报连接错误 |
| `--offline`、任意值的 `PACO_OFFLINE` | 不联网，只用保存的列表 |
| `--help`、`--dry-run` | 不选模型，不刷新 |
| `/model`、`/scoped-models`、rpc 和 TUI 启动后的后台刷新 | Pi 的联网刷新，会再请求一次目录 |

和 MG1 时期相比的变化（都是 MG2 的直接结果）：用其他 provider 时也会请求一次 Magpie 目录；网关挂起不回应时，每次启动多等 2 秒并警告；`--api-key` 不再用于查目录；启动后 10 秒内不重复查询的窗口删掉了。

`/login` 里 Magpie 的状态写明用的是哪个 key：没存 key 时是 "default key for the local gateway"，存了是 "Magpie API key"。

## 模型目录与协议

请求 `/v1/models`，保持 upstream 模型 ID（含 provider 前缀）不变。转换名称、上下文、输出上限、输入能力、reasoning 档位和价格（见下节）；无费用信息时填全零，明确这是未知价格而不是免费。

协议优先级：`native_endpoints` 中首个已支持端点 > Claude 用 Messages、Codex/GPT 用 Responses、Gemini 用 Gemini > 其他模型用网关的 Chat Completions。后两项是针对 Magpie 分发接口的默认策略，不是对任意代理的通用猜测。

| 协议 | Pi API | baseUrl |
|---|---|---|
| anthropic | anthropic-messages | root |
| responses | openai-responses | root/v1 |
| openai | openai-completions | root/v1 |
| gemini | google-generative-ai | root/v1beta |

允许目录分页；重复 ID、错误 schema、未识别的目录响应和循环分页要报错，不发布部分列表。合理缺省值用于未提供的 token 上限。

## 价格与 prompt cache 生命周期（D90）

目录里的 `pricing` 是可选对象，值是字符串、单位是 USD per token：`prompt`、`completion`、`input_cache_read`、`input_cache_write`。转成 Pi 的 `cost`（USD per **million** tokens）：input = prompt×1e6，output = completion×1e6，cacheRead = input_cache_read×1e6，cacheWrite = input_cache_write×1e6；缺字段为 0，结果用 `Number((x*1e6).toPrecision(12))` 去掉浮点噪声（`0.0000002×1e6` 二进制下是 `0.19999999999999998`）。非数字、负数或空字符串按目录 schema 错误处理（zod，和其他非法目录数据一样整份拒绝），不静默当 0。17 个实时模型没有 `pricing`，保持全零。

`promptCache` 只在已知 provider 用 5 分钟缓存时设为 `{ short: 300 }`：协议是 `anthropic`（claude id），或目录给了 `input_cache_write` 价格。不设 `long`：网关没有公布 1 小时档，猜一个会让 Pi 去预热它留不住的条目。原因：Pi 的 `CacheWarmer` 需要 `model.promptCache[retention]`（秒）才会预热，否则停在 "cache lifetime unavailable"；5 分钟是 Anthropic 已公布范围里保守的一端（Pi 的 `docs/models.md` "Prompt cache lifetimes"）。目录以后若带显式生命周期字段，另开任务处理。

保存的列表不需要额外版本号：Pi 只在新鲜列表和保存的 JSON 不同时才写（`changedCatalogEntry` 逐字节比较整份 models，etag 只是网关地址标记），所以改动前的旧条目（全零 cost、无 promptCache）在下一次联网刷新时就会被替换，不会被永久保留。

## 保存的列表

列表保存在 Pi 的 `<PACO_HOME>/state/models-store.json`（`magpie` 一项），用网关地址做标记，换地址不用旧列表。不自建第二套缓存。

写入规则：

- 列表由 Pi 发布并写入（provider 的 `refreshModels` 调 `context.publish`），Paco 不自己写这个文件，也不再引用 Pi 没导出的 `FileModelsStore`。列表没变时不写。
- 只读缓存的刷新从不写入。
- 启动时的联网刷新是等待完成的，所以 `-p`、`--list-models` 这类短进程退出时写入已经结束。写入后 Pi 的读缓存丢掉文件版本，下一次读又要加锁，所以紧接着再等一次只读刷新，把这次读也放在启动里做完。否则 rpc 的后台刷新会去做这次读，客户端马上关闭 stdin 时进程在读的中途退出，留下 `models-store.json.lock`，下一个 paco 要等最多 30 秒（Fable 第二轮审查复现，见 [noninteractive-sdk-design.md](noninteractive-sdk-design.md) 8.3 节）。
- 启动之后的联网刷新（`/model`、rpc 的后台刷新）的写入登记在 provider 的 write tracker 里。扩展的 `session_shutdown` 处理等这些写入完成；关闭开始后才查到的列表不再写入。Pi 的 rpc 和 print 模式在 `process.exit` 前会先 dispose 运行时、等 `session_shutdown`，所以 rpc 客户端在后台刷新时关闭 stdin 也不会留下锁文件（Fable 审查 F5）。

刷新失败保留已有列表，同时由 SDK 或启动警告报告错误（网关没运行的情况见上表）。key、HTTP body、带密钥的 URL 不出现在错误消息里。factory 每次加载创建独立 provider 状态；在线刷新通过 SDK 的 generation-checked publication 防止过期响应覆盖新目录；中止不发布目录。

## 网关的会话续接（D74）与跨渠道兼容（#11）

Magpie 的 `claude/` 路由在请求里带着它自己发过的 `tool_use` ID 时，会接着自己上游的会话走，只转发 tool result，同一轮里其他的用户文字被丢掉。所以 Alt+Enter 插话（steer）发到了网关，模型却看不到。用记录请求的代理实测：Paco 发出的请求里有这条消息；把 ID 换成网关不认识的，同样的请求就能被看到。Responses、Gemini 和 `antigravity/claude-*`（同样走 Messages）没有这个问题。

处理（我定的）：Messages 协议的请求里，如果最后一个带工具调用的助手消息之后有用户文字，provider 通过 pi-ai 公开的 `onPayload` 给这一次请求的工具 ID 加 `paco_` 前缀，网关就会处理整个请求。其他请求原样发出；调用方自己的 `onPayload` 仍然执行，看到的是改过的请求。改名后的 ID 不超过 Anthropic 的 64 字符上限：加前缀会超长时（例如从 Responses 模型切过来的长 ID），改用 ID 的 sha256 前 40 位。只有图片的插话也算插话。

代价（Fable 审查 F2）：插话的那次请求和下一次请求的前缀都和缓存对不上，每次插话多两次完整的 prompt cache 未命中。插话不常用，可以接受。网关修好后可以删掉这段。

此外（#11）：

- **Antigravity 与跨渠道签名/工具 ID/提示词脱敏**：同一会话从其他渠道切到 `antigravity/*`（或 `auto/*`）时，在 `stream`/`streamSimple` 进入 pi-ai 前先清理 `context.messages` 中工具调用与结果 ID（含 `callId|itemId` 两段）末尾的 `__ts(?:r|k\d+)?__[A-Za-z0-9_-]+$` 后缀，并在四种协议的 `onPayload` 中继续兜底剥离 `__ts*__` 后缀、移除不兼容的异源思维块与签名（Messages 将 `thinking` 块转为普通 `text` 块并移除 `redacted_thinking`；Chat Completions 移除 `thought_signature`/`reasoning_opaque`/`reasoning_details`/`extra_content.google.thought_signature`；Responses 移除 `reasoning` 项；Gemini 移除非 `functionCall` part 的 `thoughtSignature` 并过滤残留空 part），同时在系统提示词与会话/工具输出里的 harness 标识词及压缩摘要模板句首字符后插入 `U+200B`（词表首字符拆分定义且与网关 `@magpie-community/middleware-antigravity-cloak` 幂等对齐）。
- **Gemini 跨模型工具调用签名兜底**：在 `google-generative-ai`（`/v1beta`）协议下，pi-ai 的 `google-shared.js` 遇到跨模型历史 `functionCall` 时不写 `thoughtSignature`，而 Gemini 3/4 要求历史 `functionCall` 必须带有效签名或 `"skip_thought_signature_validator"`。`withGatewayFixes` 对缺失签名的 `functionCall` part（以及 `antigravity/*` / `auto/*` 下的所有 `functionCall` part）自动补齐 `thoughtSignature: "skip_thought_signature_validator"`。
- **忽略旧 `models.json` 的静态 `providers.magpie` 覆盖**：若用户 `<PACO_HOME>/state/models.json` 残留了早期手动配置的静态 `providers.magpie`（如顶层 `"baseUrl": "http://127.0.0.1:3425/v1"`、`"api": "openai-completions"` 或缺失 `reasoning`/`thinkingLevelMap` 的静态条目），Pi 的 `applyModelsJson` 会覆盖目录模型。`createMagpieProvider` 在 `filterModels`、`stream` 与 `streamSimple` 中按自身目录和协议规则还原每个模型的完整目录元数据、`api` 与 `baseUrl`，且 `settleRegisteredProviders` 将 `native.filterModels` 同步挂到 `composed.getModels()` 上，保证 `--model`、会话恢复与默认模型选择拿到的也是完整目录模型。

## 验证

使用临时 HOME/PACO_HOME 和本地假服务（`PACO_TEST_MAGPIE_URL`），覆盖混合协议、真实 SDK 流式转换与工具调用、启动模型解析（参数和 settings 默认值）、目录新增/删除、保存与恢复、地址隔离、列表未变时不写、超时/中止/错误响应、offline（各种 `PACO_OFFLINE` 值）/help/dry-run、网关没运行时的提示规则、`/login` key 与 `--api-key`、用其他 provider 时也刷新、Task worker。CPU 负载下重复跑，确认不留锁文件。
