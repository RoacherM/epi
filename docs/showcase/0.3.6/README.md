# 0.3.6 特性展示

[← 特性展示](../README.md)

0.3.6 为请求预算减载与长任务可靠性增强版本（无界面变化）。

## 可移植 `request-budget` 扩展与 5 分钟前台窗口

- 新增独立可移植 Pi 扩展 `src/extensions/request-budget/`（可直接 `pi -e dist/extensions/request-budget/index.js` 运行，Paco 在主会话与子代理全局启用），定位为**尽力保真减载 + 超预算可观测告警**，不改写 Pi SDK 传输层。
- 按提供商（Anthropic Claude 4.6/其他、OpenAI、Google Gemini 2.x/3+、通用）请求体字节、图片数量与单图上限进行保真修剪，通过 SHA-256 图片指纹与 `context_with_system` 正向送达记录避免误删未送达图片；仍超预算时在 TUI 与无头 `stderr` 明确告警。
- 全局 `bg-bash` 前台自动转后台窗口由 2 分钟提升至 **5 分钟**（`300s`），主会话与子代理一致生效。

## 长任务 10 分钟心跳、Prompt Cache 续温与压缩后在途保活

- 子代理默认不再于 600s 自动强杀（显式 `timeoutSeconds` / 预设仍生效），改为每 **10 分钟**向主会话投递合并槽位轻量 `[heartbeat]` 回执，防止主会话遗忘长任务。
- 长耗时 `bg-bash`（主会话与子代理）每 **10 分钟**按原始 stdout/stderr 字节增量上报状态，区分静默挂起与持续输出（疑似死循环），附带净化后的受限尾行与 `task_cancel` 恢复建议；无上限 `task_wait` 到心跳点主动交回控制权。
- 接入 Pi 1.8 `cache_warming_decision`，在存在可唤醒活跃有限期任务且 `missCost - warmCost >= $0.05` 时主动续温 Prompt Cache。
- 主会话与子代理在 `session_compact` 时持久化并一次性注入 `dispatch:in-flight` 快照，压缩后无需重新查询工具即可继续持有运行中的 `bg_*` / `job_*` 句柄。
