# Paco contributor entrypoint

Paco 是建在锁定版本 Pi SDK 之上的定制编码终端 Harness：拥有 CLI、TUI 界面、显式装配与内置扩展；Agent 循环、会话与基础工具归 Pi 内核，不 fork。

## 1. 命令

能用检查表达的规则都在这些命令里（`dist/` 同步、未使用符号、模型可见快照、复杂度、静默兜底、测试隔离沙箱、`test/repo-hygiene.test.mjs`），不在本文件重复。

```sh
npm test                                     # 构建 + 离线单测
npm run precheck                             # 合并前门禁（默认比对 main..HEAD）
scripts/dev/local-ci.sh                      # 干净 worktree 跑完整本地 CI（加 --release 先问用户）
scripts/review.sh precheck <id> main HEAD    # 冻结快照并送审（修复加 --fix；参数在 .review.json）
```

## 2. 按任务读取文档（改到对应内容时才读，避免开工全量扫 `docs/`）

- 改分支合入、子代理分工、Herdr 验收或发版：读 [开发流程](docs/dev-workflow.md) 与 [端到端验收](docs/e2e-acceptance.md)
- 改 TypeScript 规范或测试写法：读 [代码规范与质量检查](docs/code-quality.md)
- 改 CLI 参数、Manifest、Hooks、MCP 或用到 Pi 内部接口：读 [架构原则](docs/architecture.md)、[实现与契约](docs/development.md) 与 [Pi 内部接口登记](docs/pi-internals.md)
- 查历史拍板边界或登记非阻塞问题：读 [已定决策](docs/decisions.md) 或 [dogfood-issues.md](docs/dogfood-issues.md)
- 改具体模块时读对应单篇设计（如 `docs/{tui,mcp,dispatch,cli,magpie,web-search}-design.md`）；`docs/notes/` 只在追溯调研背景或用户要求时查阅，以免旧笔记干扰当前实现

## 3. 检查抓不到的事

1. **修 bug 先写复现测试**：先写出在旧代码上失败、新代码上通过的测试，再改实现。
2. **目标环境验证**：界面改动在 Herdr 同 Tab 分屏终端（按 `herdr` Skill）跑 `node dist/cli.js` 核对 [e2e-acceptance.md](docs/e2e-acceptance.md)；未跑真实终端或真实模型时写明「尚未在目标环境验证」。调付费真实模型前先问用户。不手改 `~/.paco` 安装态副本。
3. **设计先出可交互 HTML 原型**：界面、交互或流程设计先交 `scripts/probes/<名字>-prototype.html`，等用户亲自试过并同意后才改 `src/`、才合并（决策 WF6）。无界面和接口取舍的明确改动直接做完闭环。
4. **原子提交**：在 `dev/<id>` 分支用 `git commit --only -- <本次改动路径>` 提交，防止把并行会话未完成的改动卷入提交。
5. **活文档与决策同步**：改 CLI、Manifest、Hooks、MCP 或开发流程时，同步更新 `docs/{development,dev-workflow,code-quality,pi-internals}.md`（改协议或持久化格式前先写清兼容行为）。定下会约束后续工作的决定时，当轮写进 [docs/decisions.md](docs/decisions.md)，写明原因和被否掉的选项。
6. **单篇自包含设计文档**：每个子系统只维护一份当前自包含文档；一次性调研放 `docs/notes/`，旧方案及时清理或归档。
7. **独立评审**：按 `vibe-coding` Skill 的「统一评审规则」对完整功能或重构做一次全量评审；发版前只核对 `main` 评审记录、不重审已审功能。
