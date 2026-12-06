# 0.3.4 特性展示

[← 特性展示](../README.md)

0.3.4 为 Pi SDK 升级版本（`1.6.1 → 1.8.0`，无整体界面变化）。

## Pi SDK 1.8.0 同步与适配

- 同步锁定全部 `@earendil-works/pi-*` 依赖包至 `1.8.0`（解决 #19）。
- `Monitor` 适配 Pi 1.8 新增的 `commandTransport: "env"`（通过 `SHELL_COMMAND_ENV_VAR` / `PI_BASH_COMMAND` 传递命令），并在环境变量边界中显式分类 `PI_BASH_COMMAND`。
- 移除 Pi 1.7 已下线的 `PI_TELEMETRY` / `PACO_TELEMETRY` 桥接、`--help` 说明与 `enableInstallTelemetry` 配置项。
- 对齐 `/settings` 描述与每模型默认思考等级子菜单的快捷键显示格式及翻页/光标行为。
