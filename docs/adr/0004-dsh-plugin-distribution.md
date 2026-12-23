# ADR-0004：DSH 插件按 bundle + market index 双产物适配

状态：accepted（2026-10-21），部分被 [ADR-0005](0005-agent-plugins-as-source.md) 取代。仍然有效的是：DSH 是
分发适配、不进标准清单，生成 bundle 和 `format: 1` 索引两种产物，Skills 通过 provider 暴露，MCP 不能引用
插件目录，以及统一从安装命令进入。已经改变的是：

- `plugin.yaml` 的 `platform.dsh` 改为扩展目录里的 `io.github.agent-plugkit/dsh.json`。`category` 取自
  `marketplace.yaml`，`keywords` 取自 `plugin.json`，`repository.directory` 自动推导，`bundle.patch` 固定。
- bundle 生成在 `generated/dsh/<plugin>/`，源包里不再有生成文件，因此也不需要归属标记和旧产物清理规则。
  从 Git 来源安装时，`--dsh-path` 的默认值随之改变。
- `index` 并入 `build`，`install-repo` 改名为 `install`。
- 索引里的图标改为内联的 data URL：索引可能从 Git 地址读取，相对路径会让整个索引被拒绝。
- 核对基线是 DSH 0.3.0-rc.4。

## 背景

DeepSeek Harness（DSH）不读取 Agent Plugins 的 `plugin.json`。它的安装单位是 **bundle**：

- npm/Git 包内的 `package.json` 声明 `dsh.bundle.patch`；
- patch 指向一个 `cordis.patch.yml`，向 profile 组合 Loader 行；
- 用户通过 `dsh plugin --profile <name> add <spec>` 安装，bundle 自动进入
  `dsh.profile.bundles`。

DSH 另有独立的 **plugin market index**（`format: 1` JSON），列出可安装 bundle 的
npm/Git 精确来源、版本、发布时间、`engines.dsh` 与展示元数据。它与
`marketplace.json` 等客户端索引不是同一格式；DSH 的 Discover 页面通过用户配置的
http(s) URL 读取它，没有 `dsh market add` 一类 CLI，且该功能目前是默认关闭的
experimental bundle。

本项目的定位是让维护者以 `plugin.yaml` 为单一事实来源生成各客户端产物。因此需要
决定：DSH 支持是继续扩展现有客户端索引，还是新增一层分发 adapter。

## 决策

1. **DSH 是分发 adapter，不是 portable core。** 不把 DSH 字段写入 Agent Plugins
   `plugin.json`；portable Skills/MCP 契约保持原样。
2. 在 `plugin.yaml` 新增 **`platform.dsh`**，作为 DSH 专属声明：
   - `package?`：npm 包名，默认等于 `name`；
   - `title?` / `description?`：本地化文本，`en` 必填；
   - `icon?`：data URL、绝对 URL 或相对插件根的文件；
   - `engines.dsh`：必填 SemVer range；
   - `release?`：market index 所需的 `source`（npm 或 git）与
     `publishTimestamp`；
   - `category?` / `labels?` / `keywords?`：market 展示元数据；
   - `repository.directory?` / `bundle.patch?`：可选覆盖。
3. **`build` 生成 DSH bundle 包。** 仅对声明了 `platform.dsh` 的插件，在插件根生成：
   - `package.json`（`dsh.bundle.patch`、`engines.dsh`、`files` 等）；
   - `cordis.patch.yml`（MCP 行，以及有 skills 时的 provider 行）；
   - `lib/skill-provider.js`（仅 skills）。
   插件根继续是唯一来源；生成文件由 CLI 拥有，`package.json` 带
   `agentPlugkit.generated` 标记，避免覆盖用户手写文件。
   patch 换路径时不能覆盖已有非归属文件，也不能指向源文件或其他平台产物。
   迁移或退出 DSH 时，以此前生成的 `package.json` 记录确认旧 patch 归属；
   清理支持所有安全自定义路径，不以目录前缀限制。
4. **Skills 通过生成的小型 provider 暴露。** DSH 的
   `dsh-skill-filesystem.customSkillDirs` 是运行时绝对路径，无法从静态 patch
   安全锚定 bundle 包；因此生成 `ctx.skills.registerProvider` 的 provider，
   直接读取 `skills/<name>/SKILL.md`，并复用 DSH 的 frontmatter 语义。
   candidate 使用 bundled rank `600`；frontmatter 的实际读取字节纳入构建 revision 检查。
5. **MCP 通过 `@deepseek-ai/dsh-mcp-client` 行暴露。** 只映射 DSH 支持的
   `stdio` 与 `streamable-http`；`sse`、相对 `cwd`/相对 command 无法在静态
   patch 中可靠解析，直接给出构建错误。
   streamable-http endpoint 保留合法 query 参数，不套用分发来源的无 query 限制。
6. **Hooks/LSP 不生成 DSH 等价物。** DSH 0.2.1-rc.2 没有对应的声明式消费者；
   有 skills/MCP 时保留 bundle 并给出 warning，只有 hooks/LSP 时拒绝生成。
7. **`index` 生成 `dsh-market.json`。** 只收录带 `platform.dsh.release` 的插件；
   未声明 `release` 的本地-only bundle 跳过。生成器校验 npm 包名、精确 SemVer、
   `publishTimestamp`、`source`、`engines.dsh`、category/label 声明和唯一性。
   index 是 format 1 的独立文件，不混入其他客户端索引。
   写入前验证完整 bundle 与当前声明一致，并在提交时复核输入与产物 revisions。
8. **DSH 并入 `install-repo` 统一入口，不增加独立的 `install-dsh` 命令。** DSH
   没有文档化的 market 注册 CLI，因此 DSH target 的“注册”阶段是一个显式的无操作：
   - 传入 `--plugin` 时，注册结果明确写“DSH 没有市场注册 CLI”，随后由
     `installPlugins` 执行 `dsh plugin --profile <name> add <bundle>`；本地来源装
     目录，Git 来源要求显式 `--plugin`，用 `git ls-remote HEAD` 或
     `--dsh-commit` 解析 commit，再装
     `git+<repo>.git#<sha>&path:/plugins/<plugin>`；
   - 未传 `--plugin` 时返回 `[需手动]`，指向 DSH Web 的 Custom plugin markets，
     不伪装成已注册；
   - `--all` 包含 DSH，但同样遵守上述 `--plugin` 规则；Git 来源不支持 `--all`；
   - `--dsh-profile`（默认 `web`）、`--dsh-commit`、`--dsh-path` 只属于 DSH
     target，不进入其它客户端的注册/安装逻辑。
   Git 市场浏览仍通过 `dsh-market.json` 交给 DSH Discover。
   本地 manifest 与 patch 通过统一路径授权检查，不跟随符号链接。
9. **不依赖 DSH 内部包。** 生成器只依赖公开契约（文档 + format 1 规则），新增
   `semver` 仅用于精确版本与 `engines.dsh` 校验；测试 fixture 不要求安装 DSH。

## 后果

- `plugin.yaml` schema、`build`/`index` 生成物、CLI 命令都新增公开契约，需要
  README、架构文档和 E2E 覆盖。
- 带 `platform.dsh` 的插件目录会多出 `package.json`、`cordis.patch.yml` 和可能的
  `lib/skill-provider.js`；这些文件是生成物，不应手改。
- DSH bundle 是可执行包，安装后在 Host 进程内运行；DSH target 必须保持显式、
  可中断、逐插件报告，不静默安装。
- Hooks/LSP/SSE 在 DSH 目标上是明确不支持项，不能用静默丢弃换取“构建通过”。
- market index 的 `publishTimestamp`/Git commit 需要发布事实；本地-only 场景走
  `install-repo --agent dsh --plugin`，index 由发布/CI 阶段生成。Git 直装默认包目录为
  `plugins/<plugin>`，非标准布局必须显式 `--dsh-path`。

## 非目标

- 不实现 DSH 的 profile 管理、market UI 或 settings 写入。
- 不模拟 DSH 不支持的 hooks/LSP。
- 不把 DSH 内部 Cordis API 作为本项目的 Node library 契约。
