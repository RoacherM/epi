# 0.3.3 特性展示

[← 特性展示](../README.md)

0.3.3 为安全加固、TUI 生命周期与 `/review` / 子任务 / 性能修复版本（无整体界面改版）。

## 终端安全与稳定性

- 统一剥离工具输出、模型正文与思考、通知、`/review` 路径及 Web 检索标题/URL/错误中的终端控制序列（CSI/OSC/DCS/APC 与 bidi 控制字符）。
- 修复 `ui.custom()` 异步工厂异常、更新缓存写入失败与进程崩溃退出时的 `session_shutdown` 收尾；`/clone`、`/fork`、`/new` 在会话销毁前抛错不再误退应用。

## TUI 生命周期与性能

- 以显式 `phase` 状态机和编辑器弹窗栈替代分散布尔标志，杜绝并发 `/new` 重复销毁、切换期丢草稿、并发弹窗悬空与旧监听残留。
- 粘贴路径仅先读取前 4.1 KB 魔数嗅探图片，避免读取超大非图片文件；Transcript 按已定稿轮次缓存绘制结果与脊柱，降低长会话每帧开销。

## `/review`、`/trace`、子任务与信任边界

- `/review` 修复子目录与 linked worktree 下的 git 路径解析、无权限文件状态展示、`/` 搜索跳转与提示符、上下文行标注侧及批注状态流转；变更台账对齐 Pi 的 `@`/`~` 路径解析；`/trace` 缓存 edit diff。
- 子任务明示 600s 默认超时并支持软超时保留部分产出与 `resume` 覆盖参数；后台超时区分展示；stale/detached 进程组清理校验 `PI_DISPATCH_COOKIE` 并统一 SIGTERM→SIGKILL 升级；修复嵌套项目信任继承、软链 `HOME` 误判、`mcp remove` 残留 OAuth token 及 `bash-guard` 解析边界。
- 停止跟踪 `dist/` 并接入基线增量复杂度门禁（`complexity-gate.mjs`）。
