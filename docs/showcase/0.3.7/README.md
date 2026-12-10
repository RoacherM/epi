# 0.3.7 特性展示

[← 特性展示](../README.md)

0.3.7 为 Pi SDK 升级版本（`1.8.0 → 1.9.0`，无整体界面变化）。

## Google AI Ultra 订阅登录

- `/login google-ai-ultra`（或 `/login` → 账号登录 → Google AI Ultra plan）打开 Google 登录页，回调走本机 `127.0.0.1` 随机端口，PKCE + DPoP 绑定；浏览器在另一台机器上时，可把登录后地址栏里的完整 URL 粘回对话框。
- 登录页同时显示 Google 要求的 Unpaid Services 条款提示：该订阅下的请求可能被 Google 记录和审阅。
- 可用模型：Gemini 4 Hydrogen、Neon、Carbon 与 Gemini 3.5 Flash-Lite，按订阅月度额度计费。

## Pi SDK 1.9.0 同步与适配

- 同步锁定全部 `@earendil-works/pi-*` 依赖包至 `1.9.0`。
- codemode 描述末句（`When a script does not work as described: …`）改指 Paco 自带的 `docs/model/codemode.md`；Pi 1.9 起该描述每个会话固定不变，不再在 `prepareLoadout` 里重建。
- `docs/model/codemode.md` 对齐 Pi 1.9：新增 `api()` 查询、系统提示词 `codemode` 段落、工具名大小写/标点容错，`codemode.inlineBudget` 默认值改为 0。
