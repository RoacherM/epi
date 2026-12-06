# 命令行参考

[← 文档索引](README.md)

## 常用命令

```bash
# 查看 Paco 的完整参数
paco --help

# 只解析并校验配置，不启动会话
paco --dry-run

# 非交互运行
paco --model openai/gpt-4o-mini --no-session --print "Reply exactly: PACO_OK"

# 启动 Paco 自己的交互界面
paco --model openai/gpt-4o-mini
```

## 交互界面

`paco` 唯一的交互入口是它自己按 grok-build 设计写的第 4 层界面（设计见 [docs/tui-design.md](https://github.com/RoacherM/paco/blob/v0.3.1/docs/tui-design.md)）。全屏布局、Paco 启动页、`/login`、`/logout`、`/model`、`/new`、`/resume`、`/compact`、`/reload`、`/trust`、对话和流式输出、工具调用、`!` bash、`--verbose` 启动提示、`@file` 首条消息、Esc 中止、Ctrl+C / Ctrl+D 退出、扩展的对话框和面板（`select`、`custom` 等）均已支持。不是内置命令、也没有扩展注册的 `/xxx` 会作为普通文字发给模型。`--print`、`--mode json/rpc`、`--export` 和其余非 TTY 运行不进入这个界面；`paco update/install/remove/uninstall/list/config/auth` 是 Paco 自己的子命令（见 [子命令](#子命令)）。

交互启动时，Paco 启动页会直接显示 Paco 身份、Manifest 状态、核心 JSON 配置方法和 `/paco`、`/login` 等入口。Paco 发给模型的是它自己的基础 system prompt；每次 Agent 运行还会把同一份 runtime identity 注入模型上下文，告诉模型它运行在 Paco 中：当前 `PACO_HOME`/`stateDir`、Manifest 来源以及实际加载的 Rules、Skills 和 Extensions 都可核验，没有加载的资源目录不会被当成当前能力。


### 看工具块的完整输出

对话区里的工具块会截短：`read` 只显示头尾几行，`bash` 显示前 2 行和后 3 行，`grep`/`find`/`ls` 显示前 10 行，`write` 显示前 10 行。按 `Ctrl+O` 展开以后，单击 `… N more lines`（`bash` 是 `… +N lines`、`edit` 是 `… N unchanged lines`）这一行，会在屏幕中间打开一个悬浮窗显示全部内容。`!cmd` 的输出也一样。

| 键 | 作用 |
|---|---|
| `j` / `k`（可带数字）、`Ctrl+D` / `Ctrl+U`、空格 / `b`、滚轮 | 滚动 |
| `gg` / `G`、数字加 `G` | 到头 / 到尾、到第 N 行（`read` 按文件里的行号） |
| `/` 文字，回车；`n` / `N` | 搜索；下一个、上一个 |
| `:` 行号，回车 | 跳到这一行 |
| `w` | 自动换行开关 |
| `y` | 复制全部内容 |
| `q`、Esc、单击右上角 `[× Esc]` | 关闭（在 `/`、`:` 输入时 Esc 只退出输入） |

悬浮窗显示的是这次工具调用返回的内容。`read` 工具一次最多返回 2000 行或 50KB，超出的部分在 agent 下一次 `read` 的块里打开；标题里会写 `lines 1–955 of 1098 · 50.0KB limit`。换会话（`/new`、`/resume`、`/reload`）时悬浮窗自动关闭。只读，不能编辑。

### 工具耗时

对话区排在一列里：工具调用行、失败行和你的消息条，都和回复正文在同一个右边界结束（设计见 [tui-one-column-design.md](https://github.com/RoacherM/paco/blob/v0.3.1/docs/tui-one-column-design.md)）。每次工具调用的耗时是这条边界上的一个 4 格小条，每格代表一个数量级：

| 条 | 耗时 |
|---|---|
| `▏···` 到 `█···` | 10ms 以内到 100ms |
| `██··` | 约 1s |
| `███·` | 约 10s |
| `████ 2m20s` | 100s 以上，满格后补上具体时间 |

运行中条会随时间变长。按 `Ctrl+O` 展开时，条后面显示确切耗时；`/trace` 里也有每一步的精确耗时。时间只用 h、m、s 三个单位（`1h5m12s`）。长命令会在这一列内截断，完整命令可以展开或单击打开全文悬浮窗查看。

### Mermaid 图表

回复里的 ```` ```mermaid ```` 代码块会直接画成框线图（设计见 [mermaid-design.md](https://github.com/RoacherM/paco/blob/v0.3.1/docs/mermaid-design.md)）。支持 flowchart/graph、sequence、state、class、ER、pie、mindmap、timeline 和 gitGraph。只改显示：模型看到的、复制出来的仍是 Mermaid 源码。

- 代码块闭合以后才画，输出过程中先显示源码。
- 流程图横着放不下时，自动换成竖排，标签写 `mermaid · re-laid out top-down`。
- 画不出来（不支持的图、语法错误、太宽）时显示源码，标签写明原因，例如 `mermaid · gantt is not supported: showing source`。
- 嵌在列表或引用里的 mermaid 代码块不画，照常显示源码。

## 参数

`paco --help` 打印 Paco 自己维护的完整参数表（`src/args.ts` 的 `PACO_FLAG_TABLE`，同一张表驱动解析、校验和帮助文本），不附带任何其他命令行的帮助。已声明 Extension 通过扩展 API 的 `registerFlag` 注册的长参数也受支持，并列在帮助的 `Extension options` 中；无人注册的长参数在扩展加载后报错，未知短参数直接报错。资源加载参数仍受下面的 Manifest 限制。

Paco 配置相关的参数：

| 参数 | 行为 |
|---|---|
| `--dry-run` | 校验完整装配并输出无 secret 的 JSON；不启动 |
| `--no-project` | 完全禁用项目 `.paco` 发现 |
| `-a, --approve` | 本次运行信任最近的项目 `.paco/paco.json`。Paco 读取哪些配置见 [配置 · 配置隔离](configuration.md#配置隔离) |
| `-na, --no-approve` | 本次运行忽略项目配置 |
| `-v, --version` | 输出 Paco 版本 |
| `-h, --help` | 只打印 Paco 自己的帮助 |

其余模型、Session、工具、输出参数（`--provider`、`--model`、`--thinking`、`-c/--continue`、`--session*`、`-p/--print`、`--mode`、`--list-models`、`--export`、`--offline`、`--verbose` 等）的完整说明见 `paco --help`。`--verbose` 在交互界面里把启动信息（已加载的 Rules/Skills/Extensions 数量、当前模型、当前 Session）显示成对话区提示。`@file` 参数：文本文件原文内联进第一条消息，图片文件会读取为图片附件并附在首条消息中（同时保留路径提示），文件不存在会报错退出。`--session-dir` 没给时依次看 `PACO_SESSION_DIR` 环境变量、`~/.paco/state/settings.json` 里的 `sessionDir`。Paco 只读取 `PACO_*` 环境变量，不读取其他工具的环境变量；其他可用的变量有 `PACO_HOME`、`PACO_OFFLINE`、`PACO_DISABLE_UPDATE_CHECK`、`PACO_TELEMETRY`、`PACO_CACHE_RETENTION`、`PACO_OAUTH_CALLBACK_HOST`、`PACO_HYPERLINKS`、`PACO_IMAGE_PROTOCOL`、`PACO_TRUE_COLOR`、`PACO_TUI_ESC_TIMEOUT`、`PACO_CLIPBOARD_OSC52`、`PACO_CODEMODE_MAX_WORKERS`、`PACO_DISPATCH_INBOX`，完整清单见 [docs/cli-design.md](https://github.com/RoacherM/paco/blob/v0.3.1/docs/cli-design.md) §2.1。

以下参数**不提供**：`--use-theme`、`--tui-mode`（界面已经是 grok 风格的单一全屏主题，由 Paco 管理）；`--extension`/`-e`、`--skill`、`--prompt-template`、`--theme`、`--system-prompt`、`--append-system-prompt` 及其 `--no-*` 形式（Rules/Extensions 只能通过 Manifest 声明；Skills 除 Manifest 声明外还会从固定目录自动发现，见 [配置](configuration.md#manifest)；这些 flag 都不提供，直接传入会报错并提示改用 `paco install`/编辑 Manifest）。

如需隔离配置，设置绝对路径：

```bash
PACO_HOME=/absolute/path/to/paco-home paco --dry-run
```

## 子命令

```bash
paco update [--self|--extensions|--models|--all] [<source>]      # 更新 paco 本身/扩展包缓存/模型目录
paco install <source> [-l] [--approve|--no-approve]              # 把 npm:/git:/本地路径写进 Manifest 的 extensions
paco remove <source> [-l] [--approve|--no-approve]               # 从 Manifest 删除
paco uninstall <source> [-l] [--approve|--no-approve]            # remove 的别名
paco list                                                        # 列出全局与项目 Manifest 里的 Rules/Skills/Extensions
paco config [-l] [--approve|--no-approve]                        # 用 $VISUAL/$EDITOR 编辑 Manifest，保存后立即校验
paco auth print-api-key|print-bearer-token|check                # 打印或检查 provider 凭证（读写 ~/.paco/state）
paco mcp add|remove|list|login|logout                            # 配置、检查 MCP 服务，OAuth 登录/登出
```

`-l`（或 `--local`）把 `install`/`remove`/`config` 的目标从全局 `~/.paco/paco.json` 换成当前目录的 `.paco/paco.json`；目标项目未被信任时三者都会拒绝，报同一句 "not trusted" 提示，除非带 `--approve`（仅本次生效）。`paco install` 写入前会校验来源是否真实存在：`npm:` 用 `npm view <spec> version` 确认包（和版本）能解析，`git:` 用 `git ls-remote` 确认仓库可达（10 秒超时；命令缺失或返回非零都会带上原始报错说明原因；`--offline` 和 `PACO_OFFLINE` 一样跳过这项检查），本地路径确认文件存在；`git:` 只接受扩展加载器能识别的形状（host/path、显式协议 URL、scp 语法，可选 `@ref`），校验失败不写入，并说明原因。写入后需要重启 `paco` 才生效；扩展包本身不会在写入时预先下载——它们和其它 Manifest 声明的 Extension 一样，在下次 `paco` 启动时按 `--extension npm:x`/`git:x` 的方式加载，缓存在 `~/.paco/state/tmp/extensions` 下；`paco update --extensions` 清空这份缓存，让声明的来源在下次启动时重新拉取。`paco config` 的编辑结果如果校验失败，会保留编辑前的文件内容并报错。

## 升级

安装、升级（`paco update`）和 npm 安装见 [安装与升级](install.md)。
