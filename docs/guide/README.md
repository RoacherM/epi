# Paco 使用文档

[← README](../../README.md)

| 文档 | 内容 |
|---|---|
| [安装与升级](install.md) | 要求、一键安装、首次运行与认证、`paco update`、npm 安装、从源码构建 |
| [命令行参考](cli.md) | 交互界面、参数、`PACO_*` 环境变量、子命令（`install`/`remove`/`list`/`config`/`auth`/`mcp`/`update`） |
| [配置](configuration.md) | 配置隔离、配置布局、项目信任、Manifest、Skill 自动发现、`/reload`、故障定位 |
| [Magpie](magpie.md) | 内置 provider：自动模型发现、逐模型协议、缓存、离线和可选连接配置 |
| [Preview](preview.md) | `/preview`：看 agent 改了什么（diff），浏览目录，看文件、Markdown、图片和视频 |
| [Review](review.md) | `/review`：连续多文件 diff、展开上下文、版本绑定的批注与回草稿 |
| [Trace](trace.md) | `/trace`：这次会话的执行轨迹：时间轴、一步一行、五栏目详情 |
| [Task](task.md) | `paco:task`：隔离子进程里的子任务与 Agent profile |
| [MCP](mcp.md) | `paco:mcp`：`mcp.json`、codemode、`paco mcp` |
| [Hooks](hooks.md) | `paco:hooks`：事件、决策、handler 类型 |
| [网页检索](web.md) | `paco:web`：DeepSeek 与 Exa 混合检索、日期过滤、`/web` 配置、MCP 检索源 |
| [Benchmark adapter](benchmark.md) | 外部评测用的 trial adapter |

## 内建能力一览

| 能力 | 作用 | 文档 |
|---|---|---|
| `magpie` provider | 本地 Magpie 网关；自动发现模型，按模型使用 Messages / Responses / Chat Completions / Gemini | [Magpie](magpie.md) |
| `paco:preview` | `/preview` 与 `/review`：agent 改动的 diff、连续审查、版本绑定批注和三栏文件浏览，只在交互界面里，模型看不到 | [Preview](preview.md)、[Review](review.md) |
| `paco:trace` | `/trace`：会话执行轨迹，时间轴、步骤列表和五栏目详情，只在交互界面里，模型看不到 | [Trace](trace.md) |
| `paco:task` | 异步 `bash`、`task`（子代理与具名看板同伴）、`task_{status,wait,cancel,input}`、`board_{post,read,wait}`、`timer`、`outbox`、`todo` | [Task](task.md) |
| `paco:mcp` | 读 `mcp.json` 接入 MCP 服务，使用内置的原生 MCP 支持；`paco mcp` 管理 | [MCP](mcp.md) |
| `paco:hooks` | 读 `hooks.json`，在会话、提示、工具调用等事件上运行 command/http/prompt/agent handler | [Hooks](hooks.md) |
| `paco:web` | `web_search`、`web_fetch`：同时查所有配置了的检索源（DeepSeek、Exa、MCP 检索工具），合并去重、每条带日期；没有配置时模型看不到这两个工具 | [网页检索](web.md) |


