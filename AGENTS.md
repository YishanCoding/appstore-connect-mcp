# appstore-connect-mcp

## 负责什么
- App Store Connect API 的 MCP 服务和命令行工具（源码 `src/`，CLI 在 `src/cli/`）。功能与安装见 `README.md`。

## 不归这里
- 账号密钥、应用数据和发布决策不放在本仓。

## 真源
- 代码 `src/`，构建与检查命令 `package.json`，文档 `docs/`。

## 怎么推进
- 所有改动走 PR，不直接推 `main`。
- PR 里写改了什么、为什么、怎么验证的。
- 本仓公开：提交、PR 和文档里不写内部信息。

## 验证与上线
- `npm run typecheck`、`npm run lint`（2026-12-30 实测：typecheck 通过，lint 现有 1 个 error）；`npm run build:cli` 生成 `dist/ascli`。
- 没有 CI，合并不自动部署。直接运行源码的安装方式拉取并重启后生效；用编译产物的还要重新构建。
- 调用真实接口的命令可能改线上数据，不当验证用。
