# Paco contributor entrypoint

Paco 是建在锁定版本 Pi SDK 之上的定制编码终端 Harness：拥有 CLI、TUI 界面、显式装配与内置扩展；Agent 循环、会话与基础工具归 Pi 内核，不 fork。

```sh
npm test            # 构建 + 离线单测
npm run precheck    # 合并前门禁：dist 同步、lint、沙箱内全套测试（默认比对 main..HEAD）
```

- 调付费真实模型、运行 `scripts/dev/local-ci.sh --release` 之前先问用户。
- 界面、交互或流程设计先交 `scripts/probes/<名字>-prototype.html`，用户试过并同意后才改 `src/`。
- 没在真实终端或真实模型上跑过的改动，写明「尚未在目标环境验证」。
