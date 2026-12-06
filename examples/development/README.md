# 用 Paco 开发本仓库

此目录是模板，不会被 Paco 自动加载。普通使用、安装和运行测试不需要创建项目配置。

需要让 Paco 加载本仓库开发规则时，在仓库根目录执行：

```bash
mkdir -p .paco
if [ -e .paco/paco.json ] || [ -L .paco/paco.json ]; then
  echo '已有本地配置，请手动合并 rules；不覆盖现有文件。'
else
  cp examples/development/paco.json .paco/paco.json
fi
node dist/cli.js --approve --dry-run
```

模板的 `../AGENTS.md` 相对于复制后的 `.paco/paco.json` 解析，不能把模板原位置用作 `PACO_HOME`。`--approve` 仅在本次调用信任项目；交互运行也可以通过信任提示记住决定。

`.paco/` 整目录被 Git 忽略，每个 worktree 按需配置。不要提交凭证、会话或个人 provider 设置。完整开发流程见 [docs/dev-workflow.md](https://github.com/RoacherM/paco/blob/v0.3.1/docs/dev-workflow.md)。
