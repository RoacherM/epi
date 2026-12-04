# Paco 开发流程

代码规范与预检见 [code-quality.md](code-quality.md)，冒烟清单见 [e2e-acceptance.md](e2e-acceptance.md)，实现与契约见 [development.md](development.md)，拍板记录见 [decisions.md](decisions.md)。

**核心原则**：机器检查先行；同一段代码只按一个完整功能或重构在完成时盲审一次（中途开发包不单独审，也不设重复的阶段终审；原先逐包审加阶段终审让同一段代码被审两遍，对 2026 年 10 到 11 月评审日志的统计显示多轮复审占了 87% 的评审耗时，且近半数复审抓到的是上一轮修复引入的新问题）；失败可见（不吞错、不静默兜底）。

## 1. 角色与分工

| 角色 | 用什么 | 职责 |
|---|---|---|
| 主控 | paco / agy 主会话 | 计划、预检、功能完成时启动一次全量评审、合并、Herdr 实测、汇报 |
| worker | paco + magpie `claude-opus-5-5`（thinking `high`），独立 `dev/<id>` worktree | 实现、写测试、提交、交 `report.md` |
| 阅读子代理 | 内置 `task` 工具 + `reader`（`factory/deepseek-v4.1-flash`，只读） | 读不打算改的源码或长文档，结论带 `文件:行号` |
| 执行子代理 | 内置 `task` 工具 + `runner`（flash，只跑 `bash` 不改文件） | 跑全套测试、构建、基准，只回报结果与失败项 |
| 审查子代理 | `agy` 并行盲审（`gemini-4-carbon-high` + `gemini-4-argon-high`），由 `scripts/review.sh` 转调全局评审执行器驱动 | 功能或重构完成（或触及高风险路径）合入 `main` 前盲审一次冻结副本 |

- **子代理（WF5）**：用内置 `task` 工具并发派发互不依赖的阅读或长命令，不再装 `npm:pi-subagents`。子代理默认 `rules: false`、`skills: false`（`src/assembly.ts`）；需要注入仓内开发规范与预加载技能时，在 `.paco/agents/<name>.md` 预设中声明 `rules: true`、`skills: vibe-coding,ub-mode` 并传 `agent: "<name>"`（通用裁剪参数 `tools`/`excludeTools`/`workspace`/`verifyCommand` 可直接随 `task` 调用传入）。

## 2. 任务闭环（合并原 N3 逐包评审与 N6 阶段终审）

1. **计划**：界面、交互、流程设计先写 `scripts/probes/<名字>-prototype.html`，等用户试用同意后再改 `src/`（决策 WF6）。派 worker 时写 `.dev/tasks/<id>/brief.md`。一个功能中途的提交或子开发包不单独送审。
2. **实现与机器预检**：在 `dev/<id>` 分支完成代码与测试（修复前失败、修复后通过）。`scripts/dev/run-review.sh` 保留为指向 `scripts/review.sh` 的薄转发入口：
   - 功能或重构：`scripts/review.sh precheck <id> main HEAD`。
   - 带复现测试的 bug 修复：`scripts/review.sh precheck --fix <id> main HEAD`（脚本校验含 `test/**` 改动且未碰高风险路径后写 `fix.sha`；碰高风险路径或缺测试改动时拒绝 `--fix`）。
3. **一次全量评审**：带 `fix.sha` 的非高风险修复、纯文档或测试改动直接进合并；功能、重构及高风险改动跑 `scripts/review.sh start <id> HEAD` → `scripts/review.sh wait <id>` → `scripts/review.sh verify <id> HEAD` 签发 `verified.sha`（可按需先写自定义 `.dev/reviews/<id>/pack.md`，未写时由统一脚本自动生成）。
4. **合并与实测**：`git merge --no-ff dev/<id>` 合入 `main`；界面改动在 Herdr 跑 [e2e-acceptance.md](e2e-acceptance.md) ★ 条目。

## 3. 本仓评审参数

评审流程由 `vibe-coding` Skill 的「统一评审规则」规定；本仓的预检命令、高风险路径、分片与评审目录都在 `.review.json`（`test/repo-hygiene.test.mjs` 校验其中每条路径仍然存在），不在这里重复。

## 4. 交接物与目录

除合并提交外均在 `.dev/` 下（不入库）：任务放 `.dev/tasks/<id>/{brief,report,question}.md`，审查放 `.dev/reviews/<id>/{pack.md,diff.patch,shards/,precheck.log,precheck.sha,fix.sha,review-*.md,review.md,verified.sha}`。本地自开发按需复制 `(set -C; mkdir -p .paco && cat examples/development/paco.json > .paco/paco.json)`，只将 `["../AGENTS.md"]` 注入常驻规则，避免把整篇流程文档变回常驻预读。

## 5. 不可违反的约定

每条都由检查守着，改动碰到时看对应的测试：

| 约定 | 守卫 |
|---|---|
| 配置不与 Pi 共享；扩展只认 Manifest，不自动发现 | `test/ambient-isolation.test.mjs`、`test/pi-env.test.mjs`、`test/skill-discovery.test.mjs` |
| 项目配置先信任后读取 | `test/project-trust.test.mjs`、`test/trust-prompt.test.mjs` |
| 不泄露密钥 | `test/hooks.test.mjs`（报错不复述密钥）、`test/magpie.test.mjs`、`test/mcp-cli.test.mjs` |
| 失败可见（不吞错、不静默兜底） | `scripts/dev/ub-gate.mjs` |
| 对外只有 `paco` | `test/foundation.test.mjs`、`test/naming.test.mjs` |
| Pi 内部接口登记在 [pi-internals.md](pi-internals.md) | `test/pi-internals.test.mjs`、`test/pi-interface-inventory.test.mjs` |
| 版本号唯一来源是 `package.json` | `test/repo-hygiene.test.mjs` |

Issue 账本（`docs/dogfood-issues.md`）：编号 `D1…`，含级别、现象、复现、状态。P0 立刻修；P1 插到下一任务；P2 攒几条修；P3 空闲批量修。

## 6. Herdr 实测

分屏、按键与读屏操作按 `herdr` Skill。本仓特有的只有一条：粘贴图片用 `PACO_TEST_CLIPBOARD_FILE=<png>` 启动，不碰真实剪贴板。

## 7. 发版清单

`release: <版本> …` 推送前完成（由 `test/showcase.test.mjs` 和 `test/naming.test.mjs` 守卫）：

1. **核对评审记录（不重审已审功能）**：核对上一版本 tag 以来合入 `main` 的每个功能分支都有对应的 `.dev/reviews/*/verified.sha`（非高风险修复有 `fix.sha`）；只有缺少记录的部分才补审，已审过的功能不重审。
2. **`CHANGELOG.md` 与展示**：在 `CHANGELOG.md` 顶部补充本版本变更，生成 `docs/showcase/<版本>/` 并更新索引；界面变化时跑 `node scripts/docs/capture-ui.mjs`。
3. **全套测试与本地 CI**：先 `git add`/提交确保新媒体入库，再跑 `npm test` 和 `scripts/dev/local-ci.sh`。
4. **先问用户确认后发布**：执行 `scripts/dev/local-ci.sh --release`（推 `main` 并跑 `scripts/release.mjs` 打 tag、发 `paco-<版本>-bundle.tar.gz` 和 `install.sh`）。
