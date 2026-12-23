# 产品需求入口

状态：active（2026-12-23 更新）

## 目标用户

- 维护公开或私有插件市场的个人、团队和组织。
- 想让同一个插件在多个 agent 里都能用的插件作者。

## 核心问题

- Agent Plugins 统一了 Skills、MCP 和 hooks 的写法，但各客户端的支持程度不同：有的只认旧版本，有的只能加载
  Skills，hooks 的输入输出也各不相同。
- 每个客户端的市场索引格式不同。手工维护多份清单和索引容易漂移，问题往往到安装时才暴露。

## 现有做法

- 手写各客户端的清单和索引，或从模板仓库开始。
- 只校验、不生成的工具。
- 规则同步器（Ruler、LNAI）和内容市场（wshobson/agents），解决的是相邻的问题。

## 产品承诺

> Write a plugin once in the standard format. Publish it to every client from one repository.

作者只写标准插件包。CLI 负责校验，补齐各客户端还不支持的部分，并生成市场索引。一个市场可以收录本仓库的插件，也可以
收录其他仓库的插件，包括私有仓库。

## 当前阶段

支持 Claude Code、Codex、Cursor、Grok、GitHub Copilot、VS Code 和 DSH。后续按公开且可验证的客户端契约增加支持；
客户端跟上标准后，去掉对应的适配。

## 非目标

- 不做跨工具的规则同步。
- 不做内容市场。
- 不公开 Node library API。
- 不实现 Agent Plugins 的加载器或 Registry，不做安全审查和质量评分。
- 不给标准不覆盖的客户端特性设计统一的抽象，作者用客户端的原生写法。

## 成功指标

- 正确：`validate` 能在安装前发现不合规的写法和客户端做不到的部分；提交的生成物过期时 CI 会失败。
- 上手快：从 `init` 到可以安装的市场只需要几分钟。
- 维护省：客户端或标准变化时，插件作者不需要改插件。
- 采用信号：使用 agent-plugkit 维护市场的外部仓库数量。

## 风险

见 [risks.md](risks.md)。
