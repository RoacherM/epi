# 特性展示

每个版本一个目录，放这个版本新特性的录屏和截图，用于 README、发布说明和社交媒体宣发。画面全部来自真实的 Paco TUI：脚本驱动真实的应用跑一遍，逐帧采样终端格子再栅格化，不手绘、不重建界面。

| 版本 | 内容 |
|---|---|
| [0.3.8](0.3.8/README.md) | Pi SDK 升级至 `1.10.0`：新增 GPT-6.3 Astra，系统提示词新增 `<model>` 段，codemode 文档说明连接中的 MCP 服务器。无界面变化 |
| [0.3.7](0.3.7/README.md) | Pi SDK 升级至 `1.9.0`：新增 `/login google-ai-ultra`（Google AI Ultra 订阅登录，Gemini 4 系列），codemode 描述与参考文档对齐 Pi 1.9 的 `api()` 查询与 `codemode` 段落。无界面变化 |
| [0.3.6](0.3.6/README.md) | 新增可移植 `request-budget` 尽力保真减载扩展、全局前台 `bash` 5 分钟自动转后台窗口、子代理默认开放时长与 10 分钟 `[heartbeat]` 死循环/卡死巡检、Prompt Cache TTL 智能续温，以及主会话/子代理双侧压缩后在途任务保活。无界面变化 |
| [0.3.5](0.3.5/README.md) | 修复 Magpie 路由将 Paco 误识别为 `pi` 的问题：在目录发现与全部 4 种协议请求中显式发送 `X-Magpie-Agent: paco` 与 `User-Agent: paco/<版本>`。无界面变化 |
| [0.3.4](0.3.4/README.md) | Pi SDK 升级至 `1.8.0`：同步锁定全部 `@earendil-works/pi-*` 包，适配 `PI_BASH_COMMAND`（`commandTransport: "env"`）、移除已下线的 `PI_TELEMETRY`/`PACO_TELEMETRY`，对齐 `/settings` 与思考等级子菜单快捷键提示。无界面变化 |
| [0.3.3](0.3.3/README.md) | 安全加固、TUI 生命周期状态机与弹窗栈、`/review` / `/trace` / 子任务 / 信任边界与性能全面修复（终端逃逸序列剥离、4.1 KB 图片头嗅探、已定稿轮次渲染缓存、子任务 600s 软超时与 resume 参数、停止跟踪 `dist/` 与基线增量复杂度门禁）。无界面变化 |
| [0.3.2](0.3.2/README.md) | 更开阔的启动页：去掉外框，只留鹦鹉、名字和关键信息，下一步提示按需出现（决策 BR2）；`paco --help` 与未设编辑器的 `paco config` 不再往主目录写文件 |
| [0.3.1](0.3.1/README.md) | 新 logo：蓝头金喙的像素鹦鹉，启动页和 README 都只放鹦鹉，去掉紫色横杠 + π 和 `paco` 字标（决策 BR1） |
| [0.3.0](0.3.0/README.md) | 改名 Epi → Paco（命令、`~/.paco`、`paco.json`、`PACO_*`、`paco:*`），运行状态目录改为 `~/.paco/state`；系统提示词、子代理契约与 `codemode` 说明都由 Paco 自己提供，模型、会话文件和导出里不再出现 SDK 的身份；启动页换成 `paco` 字标；从 Epi 0.2.10 用 `epi update` 升级与手动迁移说明 |
| [0.2.10](0.2.10/README.md) | 异步调度路由与 KV-Cache 稳定化（DP2：`bash` `mode` 三态契约、根会话静态看板零 `setActiveTools` 抖动、`task` `role: "worker" \| "peer"` 与子代理精简）、`FixedPointGuard` 死循环提醒与 TUI `task_wait` 300s 预算钳制、无头 `Monitor` 收尾排空防重，以及 Magpie 会话亲和头与前向兼容。无界面变化 |
| [0.2.9](0.2.9/README.md) | 免 Node.js 一键安装与 Bun 预打包通用归档发行（`install.sh` 自动托管校验版 Bun、零 registry 原子切换与 `N-1` 保留、`paco update` 原地升级、Bun `fd 3` 子代理协议修复），Pi SDK 升级至 `1.6.1`。无界面变化 |
| [0.2.8](0.2.8/README.md) | 修复 `paco -p` / `--mode json` 正常退出时误杀 `bash({ isDaemon: true })` 常驻服务（`#16`）：日志文件描述符直连防断管 `SIGPIPE`、无头根会话 `detachDaemons()` 零挂起退出、跨次启动 `reconcile` 孤儿收割豁免与 `--continue` 恢复查看/取消。无界面变化 |
| [0.2.7](0.2.7/README.md) | 内置可移植异步调度与多代理协同引擎 `dispatch`（DP1）：`fd 3` 独立协议 Worker、受管异步 `bash` 与 `Alt+B`/`/bg` 前台放手、具名同伴共享看板（`board_post`/`board_read`/`board_wait` + `forkFrom`）、会话闹钟与收件箱、非阻塞异步 `branch`/`share` 工作区隔离，以及 `/tasks`、`/board` 双页签实时浮层 |
| [0.2.6](0.2.6/README.md) | 四层 `bash` 与子代理执行守卫（默认 120s 超时与 600s 秒单位校验、0ms 流式/TUI/脱管守护预检、子代理 `BASH_ENV` PGID 账本与 `PACO_WORKER_COOKIE` 孤儿进程组收割、非交互 Git/Editor 环境与退出即时 `abort()`）；统一 `task`/`Monitor` 通知门禁与账本、批量 `task` 原子回滚；`paco mcp` 子命令校验、Magpie 跨渠道签名与剪贴板图片防竞态。无界面变化 |
| [0.2.5](0.2.5/README.md) | 异步子代理即时消费、纠偏策略（`steer`/`enqueue`/`interrupt`）、`report_progress` 与 `worktree` 隔离；内置 `Monitor`/`monitor_stop`/`monitor_list` 流式后台监控；微信粘贴图片 `EPERM` 剪贴板位图回退；Magpie Gemini 轨迹规范化 |
| [0.2.4](0.2.4/README.md) | Magpie 内置 provider：Antigravity / `auto/*` 跨渠道签名与 `__ts*__` 清理及提示词脱敏、Gemini `skip_thought_signature_validator` 兜底、忽略旧 `models.json` 静态覆盖。无界面变化 |
| [0.2.3](0.2.3/README.md) | 前台子代理等待有 5 分钟预算：到期不杀作业，转后台并送回执，答案落定自己开一轮；`task_wait` 同一预算。无界面变化 |
| [0.2.2](0.2.2/README.md) | 长文折叠：单击看全文、按 e 编辑；子代理任务页：单击 task 行、底栏计数或 `/tasks` 实时查看 |
| [0.2.1](0.2.1/README.md) | 子代理的可靠交付:信箱回执、底栏微提示、实时任务行 |
| [0.1.25](0.1.25/README.md) | 内置子代理:并发、查看与纠偏、续跑、自己压缩;Magpie 价格与缓存预热 |
| [0.1.24](0.1.24/README.md) | 混合网页检索（DeepSeek + Exa，日期优先）；旋转的 x；终端全宽 |
| [0.1.23](0.1.23/README.md) | Mermaid 图表画成框线图；一列排版，工具耗时变成对齐的小条 |
| [0.1.22](0.1.22/README.md) | 回合脊柱、单行工具调用、76 列正文；`/preview`、`/review`、`/trace` 导览 |

## 约定

每次发版都要有这里的一个目录，是发版清单的一项（[dev-workflow.md](https://github.com/RoacherM/paco/blob/v0.3.1/docs/dev-workflow.md) §7），`test/showcase.test.mjs` 会检查。

- **目录**：`docs/showcase/<版本>/`，里面一个 `README.md` 说明每个文件展示了什么；宣发文案放同目录的 `announce.md`。
- **场景脚本**：`scripts/docs/showcase/<版本>.mjs`，同时是一个 Paco 扩展（默认导出注册离线脚本模型）和录制剧本（`files` 演示项目、`play` 输入步骤、`clips` 剪哪几段、`stills` 截哪几张）。新版本复制上一版改。
- **格式**：每段都出 MP4（发社交媒体用，比 GIF 清楚）；只有要在文档里内嵌显示的段落才额外出 GIF。完整导览只出 MP4，控制仓库体积。
- **诚实标注**：模型回复是脚本写好的（模型名显示为 `offline-demo`），不代表真实模型的效果和速度；工具真实执行，画面上的耗时是真实测量。
- **已发布的不重录**：每个目录记录的是那个版本当时的样子，后续版本界面变化不回头改旧目录。

## 重新生成

在仓库根目录：

```bash
npm run build
node scripts/docs/capture-showcase.mjs 0.1.22
```

额外需要：

- `ffmpeg`（切片、编码 MP4 和 GIF）。
- Python 3 与 Pillow、DejaVu Sans Mono 字体，同 [截图说明](../assets/README.md)：`PACO_SCREENSHOT_FONT_DIR` 指定字体目录，`PYTHON` 指定带 Pillow 的 Python。画面里有中文时，用 `PACO_SCREENSHOT_WIDE_FONT` 指定一个中文字体文件（macOS：`/System/Library/Fonts/Hiragino Sans GB.ttc`），双宽格子用它画；不设则显示成方框。

脚本在临时 `HOME`、`PACO_HOME` 和演示项目里运行，环境变量采用白名单：不联网、不加载真实凭证、不读你的 `~/.paco`，结束后删除临时目录。录制用的是 `@xterm/headless`，不支持图形协议，所以 `/preview` 的图片和视频画面录不到，需要在 Ghostty、kitty 或 iTerm2 里手动录。

每次输出会覆盖 `docs/showcase/<版本>/` 下的同名文件；耗时、时钟随运行而变，所以重录后媒体文件总会有差异。
