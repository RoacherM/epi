# paco 端到端验收清单

状态：2026-09-30 第一版（用户要求："沉淀一套端到端的测试文档和预期结果"）。

自动测试（`npm test`）用的是假模型和模拟终端，查不出真实终端里的问题。今天的两个 P1 都是这样漏掉的：Ghostty 的按键松开事件（D7），点击图片标签后快捷键失效（D8）。本清单是人（或主控通过 Herdr）用真实终端、真实模型逐条走的验收步骤，每条写明预期结果。

## 1. 什么时候跑

| 时机 | 跑哪些 |
|---|---|
| 每次任务合并后（[dev-workflow.md](dev-workflow.md) 第 2 节、第 6 节） | 标 ★ 的冒烟条目 |
| 大节点审查前（打审查包时附上结果） | 全部 |
| Pi 内核升级后 | 全部 |
| 修了某一块的 bug | 那一块的全部条目 |

## 2. 怎么跑

- **Herdr 路线**（主控按 `herdr` Skill 自动走，操作见 [dev-workflow.md](dev-workflow.md) 第 6 节）：在 Herdr 同 Tab 分屏终端（`herdr-app do pane.split` + `hc send / keys / read` + `pane.close`）启动 `node dist/cli.js` 发送输入、按键并读取画面；粘贴图片时用 `PACO_TEST_CLIPBOARD_FILE=<png>` 启动，不碰真实剪贴板。
- **手工 GUI 路线**（标 🖐 的条目在真实终端窗口手测）：直接在 Herdr.app 或 Ghostty 窗口运行 `node dist/cli.js`，核对 kitty 键盘协议按下+松开事件、图片预览和系统剪贴板拖选复制。
- **测试项目**：`scratchpad` 下建一个目录，放 `.paco/paco.json`（声明 `paco:mcp`）和 `.paco/mcp.json`（两个测试服务：`test/fixtures/mcp-server.mjs`，一个默认曝光，一个 `"exposure": "direct"`）。
- **模型**：`--provider magpie --model devin/claude-sonnet-5-5 --thinking high`（或按 `paco --list-models` 的 `magpie` 段选可用的 sonnet/opus 模型）。
- **记录**：每次跑完写 `.dev/e2e/<日期>-<版本>.md`，每条一行：编号、通过/失败、失败时的现象和画面。失败的条目记进 [dogfood-issues.md](dogfood-issues.md)。

## 3. 验收条目

预期结果里的"对齐 Pi"指和 Pi 自己的交互界面行为一致；"对齐 grok"指和 grok-build 实测一致（[tui-design.md](tui-design.md)）。

### 3.1 启动和退出

| 编号 | 步骤 | 预期结果 |
|---|---|---|
| ★ S1 | 在测试项目里启动 | 启动页没有边框：蓝头金喙的像素鹦鹉（决策 BR1），右边 `paco <版本>`、标语和 `model`/`config`/`loaded` 行（项目有 `paco.json` 时多一行 `project`），需要动手时下面有对应的下一步（决策 BR2）；底部输入框右下角显示模型名和 thinking 档位；没有报错，也没有 Pi 或旧产品名字样 |
| S2 | 在一个没信任过、带 `.paco/paco.json` 的新目录启动 | 先问是否信任；选"信任"后记住，下次不再问 |
| ★ S3 | 空输入框按 Ctrl+D | 退出，回到 shell，终端恢复正常（没有残留画面、光标可见） |
| S4 | 输入框有字时按 Ctrl+D | 不退出（对齐 Pi） |
| S5 | 输入 `/quit` 回车 | 退出 |
| S6 | 空输入框、没有在运行时，快速按两次 Ctrl+C | 第二次退出；输入框有字时 Ctrl+C 只清空输入框（`src/tui/keys.ts` 的 `app.clear`） |

### 3.2 对话和工具

| 编号 | 步骤 | 预期结果 |
|---|---|---|
| ★ C1 | 发一句 "list the files here" | 出现 thinking 块（`Thought for Ns`），工具调用显示成 grok 风格的块，最后有回答和 `Worked for Ns` |
| C2 | 运行中按 Esc | 停止当前回合，提示已中止；输入框可以继续输入 |
| C3 | 运行中输入一句再按 Enter | 进入排队，显示在队列区；回合结束后自动发出 |
| C4 | 运行中输入一句再按 Alt+Enter | 作为 steer 插入当前回合 |
| C5 | 有排队消息时按 Alt+↑ | 排队消息放回输入框，队列清空 |
| C6 | 按 Ctrl+O | 工具块展开/折叠，按一次切换一次 |
| C7 | 按 Ctrl+T | thinking 内容展开/折叠，按一次切换一次；右下角闪 "Thinking: expanded/collapsed"（没有思考内容时也要有这个提示，D12 回归） |
| ★ C8 | 按 Shift+Tab | thinking 档位切一档（右下角标签变化），按一次只切一档 |
| C9 | `!ls` 和 `!!ls` | `!` 的输出进入上下文，`!!` 的不进入（对齐 Pi） |

### 3.3 粘贴和图片标签（今天出问题最多的一块）

| 编号 | 步骤 | 预期结果 |
|---|---|---|
| ★ P1 🖐 | 复制一张截图，在输入框按 Ctrl+V | 出现**一个** `[Image #1]` 标签（D7 回归） |
| P2 | Cmd+V 粘贴一段 4 行以上的文字 | 折叠成 `[Pasted: N lines]` 标签（阈值 `MIN_PASTE_LINES = 4`，`src/tui/paste-chips.ts`），光标在标签后时显示预览浮窗 |
| ★ P3 🖐 | 贴一张图，鼠标**单击**这个标签，然后按 Shift+Tab、再按 Ctrl+V | Shift+Tab 能切档位，Ctrl+V 能再贴出 `[Image #2]`（D8 回归） |
| P4 | 贴图后接着打字、发送 | 用户消息块里显示文字和 `[Image #1]`；模型的回答说明它看到了图 |
| ★ P5 🖐 | 发送带图消息后，复制一张**新**截图，在下一条消息里按 Ctrl+V | 贴出新的图片标签，不是文字 |
| P6 | 剪贴板为空时按 Ctrl+V | 提示 "Nothing to paste: the clipboard holds no image or text." |
| P7 | 双击文字标签 | 展开成原文 |
| P8 | 光标在标签上按退格 | 整个标签一次删掉，不会删成半截 |
| P9 | 贴图后连按 Ctrl+-（撤销；macOS 上 Ctrl+Z 是挂起，Pi 的默认） | 按顺序撤回，标签和内容一起撤回，不会互换 |
| P10 🖐 | 在对话区拖选一段文字 | 右下角闪 "Copied!"，剪贴板里是选中的文字（"选中即复制"，对齐 Pi 的默认设置）。注意：这会覆盖剪贴板里原来的图 |

### 3.4 斜杠命令

逐个执行，预期都是"不报错、行为对齐 Pi"，特别注意的写在后面：

`/model`（弹出选择器，Esc 关闭后快捷键仍然有效）、`/thinking`、`/new`（旧会话保存、新会话为空）、`/resume`（列表里能看到刚才的会话，选中后恢复内容）、`/tree`、`/fork`、`/clone`、`/name`、`/session`、`/compact`（显示 "Compacting…"，结束后上下文用量下降）、`/reload`、`/trust`、`/copy`、`/export`、`/import`、`/hotkeys`、`/scoped-models`、`/settings`、`/share`、`/changelog`、`/bug`、`/login`、`/logout`、`/mcp`。

| 编号 | 步骤 | 预期结果 |
|---|---|---|
| ★ K1 | 打开任意弹窗（`/model`）再关掉，然后按 Shift+Tab、Ctrl+V | 快捷键仍然有效（焦点回到输入框） |
| K2 | 输入 `/` | 补全列表只有 paco 的命令，没有 Pi 独有、Paco 不提供的命令 |
| K3 | `/settings`：翻到底（↓），再搜 `Theme`；把 `Fullscreen scrollbar` 改成 `always`、`Autocomplete max items` 改成 `7`，Esc；输入 `/`；退出后看 `~/.paco/state/settings.json`，重启再开 `/settings` | 列表 18 项（`(18/18)`，Pi 1.0），搜 `Theme` 只匹配到 "Default thinking level per model"（没有主题项）；改完对话区右侧立刻出现滚动条，`/` 补全一次显示 7 行；文件里有 `fullscreenScrollbar`、`autocompleteMaxVisible`，`~/.pi` 和项目 `.pi/` 下没有新文件；重启后两项仍是新值。Esc 后 Shift+Tab、Ctrl+V 照常（同 K1） |

### 3.5 MCP 和 skills

| 编号 | 步骤 | 预期结果 |
|---|---|---|
| ★ M1 | 让模型分别调用两个测试服务的 echo | 默认曝光的服务通过 codemode 调用，嵌套调用只显示在 codemode 块里一次；direct 服务单独一个块；结果正确 |
| M2 | `/mcp` | 列出两个服务和状态；进入某个服务，路径显示的是 `.paco/mcp.json` |
| M3 | 在 `/mcp` 里停用再启用一个服务 | 改动写回 `.paco/mcp.json`，不出现 `.pi/` 目录；全部停用后 `/mcp` 仍能打开面板 |
| M4 | 退出后查进程 | 没有残留的 MCP 服务进程 |
| M5 | `paco mcp list`（信任 / 不信任的项目各一次） | 信任时列出状态；不信任时提示 not trusted，不启动服务 |
| M6 | 输入 `/skill:` | 列出 `~/.agents/skills` 里的 skills |

### 3.6 命令行和非交互

| 编号 | 步骤 | 预期结果 |
|---|---|---|
| ★ N1 | `paco -p "reply OK" </dev/null` | 输出 OK，退出码 0（注意要关掉标准输入，否则会一直等） |
| N2 | `paco --mode json -p "hi" </dev/null` | 标准输出只有 JSON 事件 |
| N3 | `paco --help`、`paco mcp --help`、`paco install --help` | 只出现 paco 的名字和参数，没有 `pi` |
| N4 | `paco --version` | 只有一行 `paco <版本>` |
| N6 | `paco -p "Without running any tools: which agent or harness are you running in, and how is it configured?" </dev/null`；再让它用 task 开一个子代理问同样的问题 | 自称 Paco，说出 `~/.paco/paco.json`（或 `$PACO_HOME/paco.json`）、项目 `.paco/paco.json` 和 `paco` 命令；主会话和子代理都不提 Pi（Issue #18） |
| N5 | `paco -e x`、`--no-extensions` 等不提供的参数 | 报错并提示改 Manifest |

### 3.7 配置隔离（每次 Pi 升级必跑）

| 编号 | 步骤 | 预期结果 |
|---|---|---|
| I1 | 在临时 HOME 的 `~/.pi/agent/` 和项目 `.pi/` 里放 settings、skills、extensions、mcp.json，启动 paco（交互和 `-p` 各一次） | 都不生效：模型、skills、扩展、MCP 服务都不出现 |
| I2 | 检查 `~/.pi/agent` | paco 运行后没有被创建或修改 |

## 4. 已知不一致（还没修，跑的时候不算失败，但要留意）

| 编号 | 现象 | 状态 |
|---|---|---|
| D9 | Pi 0.99 会把图片缩放说明（`[Image: original WxH, displayed at …]`）追加到发给模型的文字里，Paco 的用户消息块把它原样显示出来，看起来像多了一行乱码 | 已修（决策 T3 / D11，合并 e1d545c） |
| D10 | 已接：`/hotkeys` 列出切换模型（默认没绑键）、上一条/下一条提示、对话区搜索（2026-10-02 完整验收时确认，按键本身没逐个按） | 已修 |
