# 0.3.5 特性展示

[← 特性展示](../README.md)

0.3.5 为 Magpie 路由身份识别修复版本（无界面变化）。

## Magpie 路由与用量归属修复

- 在 `src/providers/magpie.ts` 中覆盖 Pi SDK 默认注入的 `pi/...` 客户端身份，为 `/v1/models` 目录发现及全部 4 种协议（Anthropic Messages、OpenAI Responses、OpenAI Completions、Google Generative AI）流式请求统一发送 `X-Magpie-Agent: paco` 与 `User-Agent: paco/<版本> (...)`。
- 修复后，无论是终端 `paco` 还是通过 `paco-t3` 接入的会话，Magpie 路由视图与 `usage.jsonl` 均正确识别并记录为 `agent: "paco"` 而非 `pi`。
