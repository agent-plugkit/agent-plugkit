# AGENTS.md

本仓库只维护 `AGENTS.md` 这一份 Agent 规则与项目上下文；`CLAUDE.md` 是指向本文件的同目录软链接，不要复制出第二份内容。

## 产品与边界

`agent-plugkit` 是一个 CLI：读取标准的 Agent Plugins 插件包，补齐各客户端还不支持的部分，生成 Claude Code、Codex、Cursor、Grok、Copilot / VS Code 和 DSH 的市场索引，并把市场注册到这些客户端。

非目标：规则同步器、内容型插件市场、公开的 Node library API。定位和路线见 `docs/product/idea-brief.md`。

## 先读哪里

- 改代码前：`docs/architecture/overview.md`，包括分层、构建与注册流程和不变量。
- 质疑“为什么以标准包为来源”“为什么要生成副本”时：`docs/adr/0005-agent-plugins-as-source.md`。
- 改终端输出时：`docs/design/terminal-interaction.md`。
- 改插件格式、命令或 `install` 行为时：`packages/cli/README.md`，它是对使用者的承诺。

## 代码规则

- commander 和 `process.exit` 只出现在 `packages/cli/src/cli.ts`；chalk 和 console 只出现在 `cli.ts` 与 `commands/`。命令通过 `CommandError` 报告领域错误。
- 客户端与标准的差异写进 `adapters/targets.ts` 这张表，依据是客户端源码、官方文档或真实输入。客户端做不到的部分写进 `limits`，让 `validate` 告诉作者。市场索引不属于标准，格式写在 `adapters/indexes.ts`。
- `packages/cli/resources/` 原样随 npm 包发布：
  - `agent-plugins/` 是官方 Schema 的副本，更新时整份替换。
  - `runtime/runtime.mjs` 在使用者的机器上运行，保持单文件、零依赖、兼容 Node.js 18；失败时以 1 退出，因为 2 在各客户端都表示拦截。
  - `plugkit/` 是 `init` 写进新市场的插件，官方市场里的同名插件独立维护。
- 改 hook 或 MCP 的桥接时，同时更新 `scripts/test-runtime.ts` 里取自真实客户端的输入。
- 配置里的路径和生成位置在访问磁盘前经过 `infrastructure/authorized-path.ts`；插件声明的路径只在内存的文件树里查找。生成物的比对和写盘都经过 `infrastructure/file-tree.ts`，构建时调用 Git 都经过 `infrastructure/git.ts`。
- 适配器只从 `application/` 导入类型，需要它的功能时由命令层传入。
- 市场、来源和发布状态写在 `marketplace.yaml`，标准清单里只放插件自己的信息。
- 抽象跟着真实需求走：出现第二个使用者再抽取，不为将来的平台或 library 预留接口（ADR-0001）。
- 生产依赖只有 ajv（JSON Schema 校验）、chalk、commander、jsonc-parser（保留注释地修改 VS Code 设置）、semver（DSH 版本范围）、yaml（保留注释地修改 `marketplace.yaml`）。新增时说明理由。

## 仓库规则

- 公开契约是命令、`marketplace.yaml`、扩展目录 `io.github.agent-plugkit/` 和生成物格式。改动它们先评估兼容性，再同步 README 和架构文档；长期决策写进 `docs/adr/`。
- 官方插件市场在独立仓库 `agent-plugkit/plugkit-marketplace`，本仓库的构建和测试不读取它。
- 本仓库根目录不是市场。`init`、`new`、`build` 都在临时目录里试。
- 公开仓库只放长期有效的产品、架构、质量和发布事实。计划、执行报告、候选取证、本机路径和凭据留在任务系统。
- 多文件或涉及公开契约的修改先做计划。

## 完成定义

- `npm run build`、`npm test`、`npm run check:public` 通过。
- 新增或变更的行为有对应断言：CLI 在 `scripts/test-cli.ts`，桥接在 `test-runtime.ts`，注册与安装在 `test-install.ts`。
- 与行为有关的文档已同步。
- 影响发布内容的改动运行过 `npm run pack:cli`，并看过文件清单。

## Cursor Cloud specific instructions

- 环境的 `install` 步骤会安装 Grok CLI（`curl -fsSL https://x.ai/cli/install.sh | bash`），二进制在 `$HOME/.grok/bin/grok`；非登录 shell 要先把该目录加进 `PATH`。
- `test-cli.ts` 和 `test-install.ts` 找到 `grok` 时会用它做真实校验和注册，没有时跳过。
- 手工验证时在临时目录运行 `init`、`build`，再运行 `install <绝对路径> --agent grok`。
