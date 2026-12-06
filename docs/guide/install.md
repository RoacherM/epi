# 安装与升级

[← 文档索引](README.md)

## 要求

- macOS 或 Linux（`arm64` / `x86_64`），系统自带 `curl` 与 `tar`（首次自动下载 Bun 时需 `unzip` 或 `python3`）
- **无需预装 Node.js、npm 或 Bun**；运行依赖由发行包预先打包锁定

## 安装

一键安装（支持 `bash` 或 `sh`）：

```bash
curl -fsSL https://github.com/RoacherM/paco/releases/latest/download/install.sh | bash
```

自定义安装目录（默认启动器落在 `~/.local/bin/paco`）：

```bash
curl -fsSL https://github.com/RoacherM/paco/releases/latest/download/install.sh | sh -s -- --dir "$HOME/bin"
```

安装器执行以下步骤，全程不需要 `sudo`，也不会在安装时访问 npm registry：

1. **准备 Bun 运行时**：优先复用 `PACO_BUN`、系统 `PATH` 中的 `bun` 或 `~/.bun/bin/bun`；若本机没有 Bun，自动下载锁定版本的 Bun 并校验 SHA-256，安装到私有的 `~/.paco/runtime/bun/bin/bun`（不污染系统 `PATH`）。
2. **下载并校验发行包**：下载对应版本的通用预打包归档 `paco-<version>-bundle.tar.gz`（含构建好的 `dist/` 与按 `npm-shrinkwrap.json` 锁定的生产依赖）并校验 SHA-256。
3. **原子切换**：解压到 `~/.paco/releases/<version>`，原子更新 `~/.paco/current` 软链并清理旧版本目录，在 `~/.local/bin/paco`（或 `--dir` / `PACO_BIN_DIR` 指定目录）写入启动器。

不希望把脚本直接交给 shell 时，可以先下载并审阅 `install.sh`。常用环境变量：

- `PACO_BIN_DIR`：启动器安装目录（等同 `--dir`，默认 `~/.local/bin`）
- `PACO_INSTALL_DIR`：发行版本与私有 Bun 的存放根目录（默认 `${PACO_HOME:-~/.paco}`）
- `PACO_BUN`：显式指定 `bun` 可执行文件路径（跳过检测与自动下载）

如果此前通过旧版 `npm install --global` 装过 Paco 且该路径排在 `~/.local/bin` 之前，安装器会提示运行 `npm uninstall -g paco` 或调整 `PATH` 顺序。

首次安装不要求创建 Manifest；`paco --no-project --dry-run` 可以空配置启动。Paco 的运行状态（认证、settings、sessions、project trust）放在 `~/.paco/state`，不读取其他工具的配置。认证可通过 provider 的 API key 环境变量提供；也可以启动 `paco` 后使用 `/login`。以前用过 Epi 的见 [从 Epi 迁移](#从-epi-迁移)。

## 升级

```bash
paco update
```

`paco update` 查询 GitHub 上最新的 Release；有新版就下载该版本的 `install.sh` 并运行，安装器同样校验 SHA-256、复用已有的 Bun 运行时并原子切换 `~/.paco/current`。交互模式每天最多检查一次新版本（后台进行，超时 3 秒），有新版时在底栏显示 `Update available! … Run: paco update`。检查结果缓存在 `~/.paco/update-check.json`，检查失败时错误也记在这里。非交互模式、`--offline`、`PACO_OFFLINE`、`CI` 环境下不检查；设置 `PACO_DISABLE_UPDATE_CHECK=1` 可以完全关闭。Paco 不做后台自动安装。

本文档描述当前主分支；安装器和 `paco update` 获取最新 GitHub Release，发布版可能落后于主分支。合并到 `main` 与发布新版本是两件事：Release workflow 在推送到 `main` 时运行，只有 `package.json` 对应版本尚无标签时才发布。

`paco --version` 输出一行：`paco <当前版本>`（具体版本号见 `package.json`，不在这里写死，避免每次发布都要改文档）。

## 从 Epi 迁移

Paco 在 0.2.10 及以前叫 Epi。Paco 不读取 `~/.epi`，也不自动迁移任何东西；安装时发现 `~/.epi` 而 Paco 还没有 `state/` 目录，会打印下面这些命令（路径按你的 `EPI_HOME`、`PACO_HOME` 算好）。用 Epi 0.2.10 的 `epi update` 升级时，`paco` 启动器装在 `epi` 旁边，并沿用它的 Bun（Epi 私有的那份除外）；`epi` 本身保持可用。

在第一次启动 `paco` 之前搬。下面的 `mv -n` 不会覆盖已有文件，目标已存在时它**什么也不做、也不报错**，旧文件留在原处。所以：`~/.paco/state` 已经存在（已经用过 `paco`）时，先把它改名留着（`mv ~/.paco/state ~/.paco/state.paco`），不要删；`~/.paco/paco.json` 已经存在时，把 `~/.epi/epi.json` 里的内容手动合并进去，不要直接搬：

```bash
mkdir -p ~/.paco
mv -n ~/.epi/pi ~/.paco/state            # 登录、设置、模型目录、会话、项目信任
mv -n ~/.epi/epi.json ~/.paco/paco.json  # 全局 Manifest
```

`~/.epi` 里其他你自己的东西也搬到 `~/.paco` 同样的位置，有哪个搬哪个：

- `skills/`、`agents/`、`mcp.json`、`hooks.json`
- `web.json`、`web-auth.json`（Web 检索的配置和 API key）
- Manifest 里用相对路径引用的文件（如 `RULES.md`、本地扩展），相对路径按 `paco.json` 所在目录解析
- `runtime/dispatch/sessions/`（子任务的对话，按 id 恢复时要用）

`releases/`、`current`、`runtime/bun` 是 Epi 自己的安装，不要搬。

每个用过 Epi 的项目里：

```bash
[ -e .paco ] && echo "已有 .paco/，把 .epi/ 里的文件逐个合并进去" || { mv .epi .paco && mv .paco/epi.json .paco/paco.json; }
```

项目里已经有 `.paco/` 时，`mv .epi .paco` 会把旧目录放进 `.paco/.epi/`，所以上面先检查。

然后：

- 把全局和项目 Manifest 里的内建能力名 `epi:task`、`epi:mcp`、`epi:hooks`、`epi:web` 改成 `paco:task`、`paco:mcp`、`paco:hooks`、`paco:web`（`disable`、`extensions` 里都要改）。
- 把环境变量 `EPI_*` 改成对应的 `PACO_*`（如 `EPI_HOME` → `PACO_HOME`）。
- 用 `paco` 确认登录、`/resume` 和 `/review` 里的批注都在，再看 `ls -A ~/.epi`：只剩 `releases`、`current`、`runtime`（以及搬空的目录）时才删 `~/.epi` 和旧启动器（`rm ~/.local/bin/epi`，或 `epi update` 时的那个目录）。还有别的文件，就是 `mv -n` 跳过、还没合并过去的，先处理掉。项目里同样看 `.epi/` 是否还在。

会话存在 `state/sessions` 下，搬迁后 `/resume`、`-c` 照常可用；Epi 写下的 `/review` 批注也照常显示。

## 从源码构建

本地开发与运行离线测试套件仍支持 Node.js `>=22.19.0` 与 Bun：

```bash
git clone --branch main https://github.com/RoacherM/paco.git
cd paco
bun install --frozen-lockfile --ignore-scripts --no-save
npm run build
npm test
```

需要让 Paco 加载本仓库开发规则时，可将 [开发配置模板](../../examples/development/paco.json) 复制到本地 `.paco/paco.json` 后显式信任项目；已有配置请手动合并，勿覆盖。模板路径以目标 `.paco/` 为基准，只引用 `AGENTS.md`（其余文档按需读取）；运行时 `.paco/` 不提交。

开发文档：[产品与架构](https://github.com/RoacherM/paco/blob/v0.3.1/docs/development.md) · [开发流程](https://github.com/RoacherM/paco/blob/v0.3.1/docs/dev-workflow.md) · [设计决策](https://github.com/RoacherM/paco/blob/v0.3.1/docs/decisions.md) · [端到端验收](https://github.com/RoacherM/paco/blob/v0.3.1/docs/e2e-acceptance.md)。根目录 [AGENTS.md](../../AGENTS.md) 是给开发代理的简短入口，不是自动生效的 Paco 运行配置。
