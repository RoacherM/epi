# MCP

[← 文档索引](README.md)

`paco:mcp` 默认开启（`"disable": ["paco:mcp"]` 可关掉，关掉后不读 `mcp.json`，`paco mcp list` 里每个服务显示 `not loaded`），创建 `~/.paco/mcp.json` 即可接入服务：

```json
{
  "mcpServers": {
    "docs": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } },
    "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] }
  },
  "autoEnableCodemode": true
}
```

传输只有 stdio（`command`/`args`/`env`/`cwd`）和 streamable HTTP（`url`/`headers`/`oauth`）；不支持 SSE、unix socket。`${ENV_NAME}`/`$ENV_NAME` 在连接前展开，`!command` 执行子进程取值。可信项目的 `<repo>/.paco/mcp.json` 在全局配置之后合并，同名服务项目覆盖全局。用 `paco mcp add/remove/list/login/logout` 管理（见 [命令行参考](cli.md#子命令)），或直接编辑文件后 `/reload`（要求当前进程已启用 `paco:mcp`；修改 Manifest 的扩展选择需重启）。

模型默认通过 `codemode` 工具调用 MCP 服务（写 JS 脚本批量/串联调用），配了服务时自动启用；某个服务想让模型直接看到，加 `"exposure": "direct"`（也可以用 `toolExposure` 按工具设置）。`/mcp` 打开管理面板（登录、重连、启用/停用、改曝光方式）；没有配置任何服务时提示怎样创建 `mcp.json`。

MCP 配置只读上面两份文件，项目文件只在项目可信时读取；连接、OAuth、工具注册和 `/mcp` 面板都由内置的原生 MCP 支持完成。凭据明文存在 `~/.paco/state/mcp-auth.json`（不进系统钥匙串），连接日志在 `~/.paco/state/mcp.log`。
