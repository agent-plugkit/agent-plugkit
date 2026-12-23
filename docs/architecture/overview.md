# 架构概览

状态：active（2026-12-23 更新，按当前代码描述）

`agent-plugkit` 读取标准的 [Agent Plugins](https://agent-plugins.org/specification) 插件，补齐各客户端还不支持的
部分，并生成各客户端的市场索引。为什么这样设计见 [ADR-0005](../adr/0005-agent-plugins-as-source.md)。

## 仓库

```text
package.json       私有的 workspaces 编排器，不发布
packages/cli/      公开的 npm 包 agent-plugkit：源码、测试、随包资源
docs/              产品、架构、质量和发布事实
scripts/           公开内容检查
```

官方插件市场在独立仓库 [`agent-plugkit/plugkit-marketplace`](https://github.com/agent-plugkit/plugkit-marketplace)，
不参与本仓库的安装和构建。出现第二个真实消费者之前，不预建新的 workspace 或共享包。

## 公开契约

1. **命令行**：`init`、`new`、`validate`、`build`、`update`、`install`，全局选项 `--root`，以及退出码。
2. **配置**：`marketplace.yaml` 和扩展目录 `io.github.agent-plugkit/`（含 `dsh.json`、hook 的 `timeout` 和
   `statusMessage`）。插件的其余部分由 Agent Plugins 规范定义。
3. **生成物**：`generated/`、五个客户端的 `marketplace.json`、`dsh-market.json`。

内部的 TypeScript 函数不是公开 API，见 [ADR-0001](../adr/0001-cli-only-public-contract.md)。

## 分层

```text
packages/cli/
├── src/
│   ├── cli.ts              参数、帮助、错误到退出码
│   ├── commands/           每个命令一个 run*，拥有终端输出
│   ├── application/        读取和校验、外部来源、组装生成物、注册编排
│   ├── adapters/           客户端差异表、适配包、索引、DSH、注册方式
│   ├── infrastructure/     Git、文件树、路径防护、子进程、VS Code 设置
│   ├── schema/             marketplace.yaml 和扩展目录的结构，官方 Schema 的加载
│   └── core/、utils/       错误类型、资源定位、frontmatter、文本清理
├── resources/              原样随包发布：官方 Schema、运行时、内置的 plugkit 插件
└── scripts/                测试
```

- commander 和 `process.exit` 只在 `cli.ts`；chalk 和 console 只在 `cli.ts` 与 `commands/`。
- 生成适配包和索引的适配器是纯函数：输入 `application/load-plugin.ts` 的插件模型，输出内存中的文件树。适配器只从
  `application/` 导入类型，需要它的功能时由命令层传入。
- 插件内容和生成物的磁盘访问集中在 `infrastructure/`：`source-files.ts` 把插件的源文件读成文件树，`file-tree.ts` 比对和
  写盘。构建时调用 Git 都经过 `git.ts`，它清掉 Git hook 传来的仓库变量，也不采信插件目录里的仓库配置。这一层之外的写盘
  只有三处：`load-marketplace.ts` 修改 `marketplace.yaml`，`resolve-source.ts` 管理外部仓库的缓存，`init` 和 `new` 新建文件。
- `resources/` 与编译结果的相对位置在源码和 npm 包里相同，统一由 `core/resources.ts` 定位。

## 构建

```text
marketplace.yaml
      │ load-marketplace
      ▼
每个插件：resolve-source      本地目录，或按地址和提交缓存的裸仓库
      │ source-files          本地以 Git 的清单为准；外部直接读对象库，不检出
      ▼
load-plugin                   按官方 Schema 和规范校验，得到插件模型
      │ compose
      ├─ packages + overlay   适配包 → generated/<client>/<plugin>/
      ├─ indexes              各客户端的 marketplace.json
      └─ dsh                  bundle → generated/dsh/<plugin>/，索引 → dsh-market.json
      ▼
内存中的文件树                validate 只报告；build --check 比对；build 写盘
```

每个客户端要么直接引用源包，要么引用 `generated/` 里的一份。源包自带它的原生清单时直接引用，Codex 和 Copilot 例外，它们
以标准清单为准。`adapters/targets.ts` 记录客户端认识的标准版本、原生文件的位置、hook 事件的对应关系和做不到的部分；新的差异
加在这张表里。市场索引不属于标准，各家的格式和能表达的来源写在 `adapters/indexes.ts`。

适配包的内容依次是：源包里与客户端无关的文件、客户端的原生清单和配置、扩展目录里该客户端的内容。标准清单和
其他客户端的配置不会留在里面，否则 Cursor 这类会读多种文件的客户端会把同一份配置加载两次。Codex 在叠加之后再降到
1.0.0，作者写在 `codex/` 里的清单也按同样的规则处理。

## 运行时

适配包用到 hooks 或需要补齐的 stdio MCP 时，扩展目录里带两个文件：

- `runtime.mjs`：来自 `resources/runtime/`，单文件、零依赖，支持 Node.js 18 以上；
- `runtime.json`：客户端、市场和插件的名字，以及原始的 hooks 和 MCP 声明。

客户端的配置只负责启动它：

- `hook <event> <index>` 把客户端的输入转成标准输入，启动 handler，校验输出，再转成客户端的格式。规范要求推断不准时
  省略 `tool_profile`，所以拿不到确切结果的工具调用不带它。
- `mcp <server>` 展开占位符，设置工作目录和环境变量，再把标准输入输出直接交给服务器进程。

handler 退出就算结束，它的输出由运行时转发。handler 留下的后台进程因此占不住客户端的管道，否则客户端会一直等到超时，
丢掉已经给出的拒绝。

数据目录优先用客户端提供的；客户端不提供时用 `${XDG_DATA_HOME:-~/.local/share}/agent-plugkit/<client>/<marketplace>/<plugin>`，
Windows 上是 `%LOCALAPPDATA%`。

## 注册与安装

```text
本地目录 | owner/repo | HTTPS、SSH Git 地址
                 │
           归一化与安全检查
                 │
           各客户端的注册方式
     ┌───────────┼───────────┬──────────┐
     ▼           ▼           ▼          ▼
 原生命令     VS Code 设置   手工步骤   无注册步骤
 Claude、Codex             Cursor     DSH
 Grok、Copilot
     └───────────┼───────────┴──────────┘
                 ▼
      逐个客户端的结果与汇总退出码
```

`application/marketplace-registration.ts` 只管来源归一化、顺序、汇总和退出码。可执行文件、参数、能力探测、本地索引
位置和恢复提示都在 `adapters/marketplace-registration.ts`。子进程经 `infrastructure/process-runner.ts` 以
`shell: false` 逐个运行；收到 SIGINT 时取消当前子进程并汇总剩余目标，不理会 SIGINT 的子进程会被限时终止。

DSH 没有注册市场的命令。传入 `--plugin` 时执行 `dsh plugin --profile <name> add <bundle>`。浏览市场由 DSH 读取
`dsh-market.json`。DSH 的 bundle 在宿主进程内运行，所以只安装用户点名的插件，并且：

- 本地来源由 `application/dsh-bundle.ts` 重新组装点名的 bundle，与磁盘上的不一致就拒绝，多出被 `.gitignore` 忽略的文件也算。
  插件来自别的仓库时按锁定的提交取回再比对，取不到同样拒绝。
- Git 来源锁定到提交，由 DSH 自己取回。

## 关键不变量

构建：

- **源包是唯一来源**：生成物都能重新推导，不手工修改。
- **结果可重复**：同一份内容在任何机器上生成相同的文件。文件清单取自 Git；可执行位取 Git 会记录的值，`core.fileMode` 为
  false 时（例如 Windows）看索引，否则看磁盘；外部插件按 `sha` 取得；生成物里没有时间和本机路径。`build --check` 不计较
  换行，因为 Git 检出时可能转换。
- **有错误就不写盘**：先在内存里组装全部结果，任何插件有错误都不写入。
- **生成位置完全归工具所有**：多出来的文件会被清除，被 `.gitignore` 忽略的除外。`generated/` 带有标记，没有标记却有别的文件
  时拒绝接管。
- **路径不越界**：`marketplace.yaml` 里的本地来源和每个生成位置都经 `authorized-path.ts` 检查，越出仓库或经过符号链接时拒绝。
  插件声明的路径只在内存的文件树里查找，不会打开磁盘上的文件。
- **外部仓库不可信**：只读取锁定提交里的对象，不检出，所以其中的配置、过滤器和符号链接不会在本机起作用。缓存按地址区分，
  换一个地址就要重新拉取，不能借走别的仓库里的私有内容。
- **不静默丢弃**：客户端做不到的部分，以及它不接受而改掉或略去的清单字段，由 `validate` 列出；DSH 无法运行的 MCP 直接报错。
- **hook 失败不拦截**：运行时失败时以 1 退出。退出码 2 在各客户端都表示拦截，不能使用。
- **市场信息不进标准清单**：分类、来源、面向的客户端都属于 `marketplace.yaml`。

注册与安装：

- **安装需要点名**：默认只注册市场；传入 `--plugin` 才通过客户端自己的命令安装。没有公开安装命令的客户端报告需手动，
  不写它们的私有缓存（见 [ADR-0003](../adr/0003-install-repo-plugin-install.md)）。
- **来源按内容识别**：注册前先列出已有市场，来源相同就跳过；安装时也按来源找市场名，不按名字猜。本地来源只比较真实路径；
  Git 地址忽略协议和主机的大小写，保留路径大小写；GitHub 的简写、HTTPS 和 SSH 视为相同。
- **本地来源只读**：VS Code 的设置文件与来源相同、在来源之内，或经符号链接指回来源时，写入前就失败。
- **先检查再呈现**：来源的原值、解码后的值和真实路径里有控制字符时直接拒绝，不输出到终端，也不交给客户端。
- **VS Code 设置是尽力而为的事务**：保留注释和无关设置，检测到冲突就停止。Node 没有带条件的 rename，仍有一个很窄的
  覆盖窗口，由 [TD-001](../quality/technical-debt.md#td-001vs-code-原子新-inode-并发替换窗口) 跟踪。
- **部分完成不回滚**：一个客户端失败不影响后面的，最终以 `0`、`1`、`2`、`130` 表达结果。

仓库：

- **根目录不是市场**：根目录没有 `marketplace.yaml`、插件或客户端索引。
- **发布包自包含**：`prepack` 总是重新构建，发布不依赖已有的 `dist`。

## 测试与质量门

| 命令 | 覆盖 |
| --- | --- |
| `npm run test:runtime` | 生成适配包并按各客户端的方式执行 hooks 和 MCP，输入取自真实客户端 |
| `npm run test:cli` | 在临时市场里运行真实命令，检查输出和生成的文件；装了 Claude Code、Codex、Grok 时用它们校验 |
| `npm run test:install` | 用假的客户端和临时设置测试注册、安装和中断；装了 Grok 时实际注册一次 |
| `npm run test:package` | 打包、核对文件清单，安装后走一遍流程 |
| `npm run check:public` | 阻止内部计划、本机路径和凭据进入公开仓库 |

`npm test` 依次运行前四项。CI 在 Linux 的 Node.js 20 和 22 上运行全部检查，在 18 上只运行运行时测试，在 Windows 上运行
运行时和 CLI 测试。Windows 上 Codex 和 Cursor 的 hook 命令按它们的方式交给 PowerShell 执行，7 和系统自带的 5.1 都测。

测试通过不代表已经推送、发布，或在所有客户端里实际运行过。
