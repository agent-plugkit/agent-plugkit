# Agent Plugkit

用标准的 [Agent Plugins](https://agent-plugins.org/specification) 写一次插件，发布成 Claude Code、Codex、
Cursor、Grok、GitHub Copilot、VS Code 和 DSH 都能安装的市场。

本仓库开发并发布 `agent-plugkit` CLI：

- [`packages/cli`](packages/cli/)：npm 包 `agent-plugkit`。用法见它的 [README](packages/cli/README.md)。
- [`docs`](docs/)：产品、架构、ADR、质量和发布文档。先读[架构概览](docs/architecture/overview.md)。

## 使用官方插件

官方插件在独立仓库 [`agent-plugkit/plugkit-marketplace`](https://github.com/agent-plugkit/plugkit-marketplace)。
一条命令注册市场并安装插件，需要 Node.js 20 或更新版本，以及对应客户端的 CLI：

```bash
npx agent-plugkit install agent-plugkit/plugkit-marketplace --agent claude --plugin musekit
npx agent-plugkit install agent-plugkit/plugkit-marketplace --agent codex --plugin musekit
```

## 开发

```bash
npm install
npm run build
npm test
npm run pack:cli
npm run check:public
```

从源码运行 CLI：

```bash
npm run agent-plugkit -- --help
npm run agent-plugkit -- --root /path/to/marketplace validate
```
