# 0.3.0 特性展示

[← 特性展示](../README.md)

0.3.0 把产品从 Epi 改名为 **Paco**，并让 Paco 完全独立于底层 SDK 的身份和配置（Issue #18，决策 NM4、NM5）。

![Paco 0.3.0 启动页：paco 字标、runtime Paco 0.3.0](../../assets/paco-welcome.png)

## 1. 改名 Paco

- 命令 `paco`、全局目录 `~/.paco`、项目目录 `.paco/`、Manifest `paco.json`、环境变量 `PACO_*`、内置能力 `paco:task` / `paco:mcp` / `paco:hooks` / `paco:web`、斜杠命令 `/paco`。
- 启动页换成 `paco` 字标，`runtime` 一行显示 Paco 自己的版本；`paco --version` 只打一行。
- 运行状态（登录、设置、模型目录、会话、项目信任）放在 `~/.paco/state`。

## 2. 模型只知道 Paco

- 系统提示词由 Paco 自己生成，不再带 SDK 默认的「running inside pi」开头、`PI_*` 提示和指向 SDK 文档的段落；会话文件、`--mode json`、rpc 和导出里也一样。
- 主会话和子代理的 Runtime Contract 只说 Paco，问它「你跑在什么里、怎么配置」会答 Paco、`paco.json` 和 `paco` 命令。
- `codemode` 照常开着（含 `models` 辅助函数），说明改指随发行包附带的 `docs/model/codemode.md`。

## 3. 从 Epi 升级

- Epi 0.2.10 的 `epi update` 会安装 Paco：`paco` 装在 `epi` 旁边，沿用它的 Bun，`epi` 本身保持可用。
- 旧数据不自动迁移；安装器发现 `~/.epi` 时打印不覆盖文件的 `mv -n` 命令，完整步骤见 [从 Epi 迁移](../../guide/install.md#从-epi-迁移)。
