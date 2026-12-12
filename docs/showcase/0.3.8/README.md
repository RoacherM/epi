# 0.3.8 特性展示

[← 特性展示](../README.md)

0.3.8 为 Pi SDK 升级版本（`1.9.0 → 1.10.0`，无整体界面变化）。

## GPT-6.3 Astra

- `openai` 与 `openai-codex` 提供商新增 `gpt-6.3-astra`。该模型不接受 `none` / `minimal` 推理强度，因此不能把思考档位设为 `off`。

## 系统提示词 `<model>` 段

- 对齐 Pi 1.10：系统提示词在 `<skills>` 与 `<cwd>` 之间写明当前请求所用模型（`You are powered by the model …`），切换模型后随之更新。
- 修复 Manifest 扩展包装 `event.systemPrompt` 时，Paco 因多出的 `<model>` 段认不出自身提示词、导致 `<tools>` 与 `<rules>` 丢失的问题。

## Pi SDK 1.10.0 同步与适配

- 同步锁定全部 `@earendil-works/pi-*` 依赖包至 `1.10.0`。
- 长对话渲染更快（5 万行对话单帧约 8 ms，原约 57 ms），西里尔字母等非 ASCII 文本换行快约 8 倍。
- llama.cpp 模型按聊天模板提供的推理档位显示 `/thinking` 选项。
- `docs/model/codemode.md`：仍在连接的 MCP 服务器在 `codemode` 段中以 `connecting` 列出，脚本可直接调用其工具，调用最多等待一分钟。
