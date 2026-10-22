# agent-plugkit

`agent-plugkit` is a CLI-first toolkit for building and maintaining AI agent plugin marketplaces.

It lets you keep plugin metadata in one declarative `plugin.yaml`, then generate an [Agent Plugins 1.0](https://agent-plugins.org/specification) portable package, Claude Code and Codex native artifacts, DSH bundles and market indexes, and client marketplace indexes from that source.

## Why

AI coding agent ecosystems now have rules sync tools, Agent Skills, content marketplaces, MCP registries, and platform-native plugin formats. `agent-plugkit` focuses on one narrower job: helping teams operate a structured plugin marketplace repository without hand-editing every platform manifest.

It is not a rules synchronizer like Ruler or LNAI, and it is not a content catalog like wshobson/agents. It is the maintenance toolchain for your own marketplace.

## Install

```bash
npx agent-plugkit --help
```

For a repository that wants a pinned version:

```bash
npm install --save-dev agent-plugkit
```

## Commands

```bash
npx agent-plugkit init-repo [name] --organization "Team Name" [--no-plugkit]
npx agent-plugkit init <plugin-name> --type <skill|mcp|lsp|hook>
npx agent-plugkit add <skill|mcp|lsp|hook> <plugin-name> <component-name>
npx agent-plugkit import-skill <source-dir> [plugin-name] [--description "..."] [--author "..."]
npx agent-plugkit build [plugin-name] --all
npx agent-plugkit index
npx agent-plugkit validate [plugin-name] --all
npx agent-plugkit release-local
npx agent-plugkit install-repo <git-repo|local-path> [--agent <agent>...] [--all] [--plugin <name>...]
```

Use `--root <dir>` when running from outside a marketplace repository:

```bash
npx agent-plugkit --root /path/to/marketplace validate --all
```

## Marketplace Shape

```text
.
├── marketplace.yaml
├── plugins/
│   ├── plugkit/
│   │   ├── plugin.yaml
│   │   └── skills/
│   │       ├── setup/
│   │       │   └── SKILL.md
│   │       └── maintain/
│   │           └── SKILL.md
│   └── my-plugin/
│       ├── plugin.yaml
│       ├── plugin.json
│       ├── mcp.json              # only when MCP servers are declared
│       ├── package.json          # only when platform.dsh is declared
│       ├── cordis.patch.yml      # only when platform.dsh is declared
│       ├── lib/                  # only for DSH skills
│       └── skills/
├── .github/plugin/marketplace.json
├── .cursor-plugin/marketplace.json
├── .claude-plugin/marketplace.json
├── .agents/plugins/marketplace.json
├── .grok-plugin/marketplace.json
├── dsh-market.json               # only when a plugin has platform.dsh.release
└── marketplace.json
```

Each plugin owns a `plugin.yaml`:

```yaml
name: my-plugin
version: "0.1.0"
description: "Describe the plugin"
author:
  name: "Team Name"
category: tooling
tags: []

components:
  skills:
    - name: my-plugin
      path: skills/my-plugin
      description: "Skill description"

platform:
  codex:
    interface:
      displayName: "My Plugin"
      capabilities: ["Interactive", "Write"]
      defaultPrompt:
        - "Help me use My Plugin."
  dsh:
    package: "@team/my-plugin"   # optional; defaults to name
    title:
      en: My Plugin
    description:
      en: Describe the plugin for DSH.
    engines:
      dsh: ">=0.2.1-rc.2 <0.3.0"
    release:                     # optional; required for dsh-market.json
      source:
        type: npm
        # registry: https://registry.example.com/
      publishTimestamp: 1760000000
```

The canonical `name` is also the portable package identifier: use 2–64 lowercase letters,
digits, or single hyphens, with an alphanumeric first and last character; consecutive `--` is
rejected before any Agent Plugins manifest is generated.

`platform.codex.interface` is optional. `capabilities` is an array of non-empty strings;
`defaultPrompt` accepts one to three non-empty strings of at most 128 characters each. When these
fields are omitted, the Codex adapter emits `capabilities: []` and a safe
`defaultPrompt: ["Help me use <Display Name>."]` fallback. Optional `author.email` and `author.url`
are omitted from the Codex manifest when they are not declared instead of being written as empty
strings.

Supported components:

- `skills`: Agent Skills instruction directories discovered strictly as `skills/<name>/SKILL.md`; `validate` checks the required frontmatter, directory/name match, and declared/discovered set.
- `mcp`: MCP server metadata. Legacy or explicit `stdio` supports `command`, `args`, `env`, and `cwd`; `streamable-http` and `sse` support `url` and `headers`.
- `hooks`: Claude Code hook configuration. The current Codex ingestion manifest does not accept a `hooks` field, so the Codex adapter deliberately omits it.
- `lsp`: Claude Code LSP configuration. Pair it with a skill when Codex strategy guidance is needed.

Optional portable metadata can be declared as `homepage`, `repository`, and `license` alongside the existing author and tag fields. Transport path, URL, and header safety is validated before delivery; invalid servers are never silently dropped or converted to another transport. MCP `env` and `headers` are visible package data, not portable secret or OAuth mechanisms—do not place credentials in them.

`platform.dsh` is an opt-in distribution adapter, not part of the Agent Plugins portable contract. It maps DSH's bundle + market index format; DSH does not read `plugin.json`. Skills and MCP are mapped; hooks and LSP have no DSH 0.2.1-rc.2 equivalent and are reported as build warnings after a supported bundle is still generated. `sse` MCP and bundle-relative `cwd`/command are rejected because a static DSH patch cannot resolve them safely.

## Agent Plugins and Client Marketplaces

`agent-plugkit build` emits the fixed Agent Plugins 1.0.0 portable contract at each plugin root:

- `plugin.json` with the canonical 1.0.0 schema identifier.
- `skills/<name>/SKILL.md` as the protocol-discovered Skill set.
- `mcp.json` when MCP servers are declared.

Agent Plugins 1.0 standardizes portable Skills and MCP servers. Hooks, LSP configuration, installation sources, registries, and marketplace/update policy remain client-specific. That boundary follows the [Agent Plugins client implementer guidance](https://agent-plugins.org/client-implementers); the client indexes below are distribution adapters, not fields in the portable manifest.

After a repository is available to its intended users, `install-repo` registers its generated
indexes with selected clients:

```bash
npx agent-plugkit install-repo OWNER/REPO
npx agent-plugkit install-repo OWNER/REPO --agent claude --agent codex
npx agent-plugkit install-repo /absolute/path/to/marketplace --all
```

To register a marketplace and install plugins from it in one step, add `--plugin` (repeatable):

```bash
npx agent-plugkit install-repo agent-plugkit/plugkit-marketplace --agent claude --plugin musekit
npx agent-plugkit install-repo agent-plugkit/plugkit-marketplace --agent codex --plugin musekit
```

After a target completes, `--plugin` runs that client's install command. Claude/Codex read
`plugin marketplace list --json` to find the marketplace name registered for the same source
(matched by path/URL/repo, not by name); DSH skips that lookup and installs directly into its
profile:

| Target | Install command |
| --- | --- |
| `claude` | `claude plugin install <plugin>@<marketplace>` |
| `codex` | `codex plugin add <plugin>@<marketplace>` |
| `dsh` | `dsh plugin --profile <dsh-profile> add <bundle>` |

Pass only the plugin name (for example `musekit`); `@marketplace` is resolved automatically for
Claude/Codex. DSH uses `--dsh-profile` (default `web`); Git sources also accept `--dsh-commit <sha>`
and `--dsh-path <dir>` (default `plugins/<plugin>`). If a client CLI is missing, both its
registration and its plugin installs are reported as `[缺少 CLI]` with an install hint. Targets
without a documented plugin install command (Grok Build, GitHub Copilot, VS Code, Cursor) still
register the marketplace, and each requested plugin is reported as `[需手动]`. The supported install
commands are idempotent, so re-running the same command is safe.

Without `--agent` or `--all`, an interactive terminal shows a numbered multi-select and defaults to
the targets that can currently be handled automatically. Non-interactive callers must pass an
explicit selection. Target IDs are `claude`, `codex`, `grok`, `copilot`, `vscode`, `cursor`, and
`dsh`; repeated `--agent` values are deduplicated and `--all` includes Cursor and DSH. The DSH target
has no marketplace-registration primitive: with `--plugin` it installs those bundles into a DSH
profile, and without `--plugin` it reports `[需手动]` with the Discover/index instructions.

Client behavior is deliberately adapter-specific:

- Claude Code, Codex, Grok Build, and GitHub Copilot share one native registration path: probe
  `plugin marketplace add --help`, then `plugin marketplace list --json` and skip `add` when the
  source already matches by path/URL/repo (not marketplace name alone). If list is unavailable or
  does not match, they run `plugin marketplace add <source>`; residual “already configured /
  already added / already on disk” failures still count as completed.
- VS Code atomically updates the current user's JSONC `settings.json`, enables
  `chat.plugins.enabled`, and deduplicates `chat.plugins.marketplaces`. Local directories are stored
  as `file://` URIs. Comments, trailing commas, indentation, unrelated settings, and the existing
  file mode are preserved. Only a safe absolute user configuration root and lossless UTF-8 input
  are accepted. If deduplication cannot retain existing comments, or the file is malformed or
  a revision/guard check detects a concurrent change, registration fails without overwriting it.
  This is a pure Node best-effort transaction rather than filesystem compare-and-swap: an
  uncooperative writer that atomically replaces the path with a new inode after the last observable
  check but before either candidate commit or guard-content recovery rename can still be overwritten.
  Failure output therefore directs users to inspect the current file instead of claiming every
  failure left the original untouched. A local Marketplace cannot contain, equal, or resolve through
  a symlink to the selected VS Code user settings path.
- Cursor remains selectable but returns a manual task: Team/Enterprise administrators use
  Dashboard → Plugins → Add Marketplace → Import from Repo. No private cache, database, or
  undocumented Cursor command is touched.

Accepted sources are an existing local directory, `owner/repo`, an HTTPS Git URL, or an SSH Git
URL. Missing path-like inputs, ambiguous bare values, option-like values, non-HTTPS Web URLs, and
sources containing C0/C1/DEL control characters (including percent-decoded URL controls), dot-only
Git shorthand segments, or embedded URL credentials are rejected before any client action. A local
directory must already contain the selected client's generated index or, for DSH, its generated
bundle files; `install-repo` never builds or repairs them.

Each target is processed in a fixed order and a failure does not stop later targets unless a user or
child-process interrupt occurs. The final text summary uses explicit labels such as `[完成]`,
`[缺少 CLI]`, `[需手动]`, and `[失败]`:

| Exit code | Meaning |
| --- | --- |
| `0` | Every selected target completed registration or VS Code configuration injection (and every requested plugin install) |
| `2` | At least one target completed and at least one target is missing, manual, or failed |
| `1` | No target completed, or source/argument preflight failed |
| `130` | The user or a client process interrupted the run |

The generated indexes still support direct client flows when needed:

- GitHub Copilot CLI checks root `marketplace.json` before `.github/plugin/marketplace.json`; `agent-plugkit` emits the same client-compatible bytes at both paths so the legacy root mirror cannot shadow the canonical GitHub index. The Claude path remains a client fallback:

  ```bash
  copilot plugin marketplace add OWNER/REPO
  copilot plugin install PLUGIN_NAME@MARKETPLACE_NAME
  ```

- VS Code can register the same Git marketplace in `settings.json`, then install from the Agent Plugins view or Agent Customizations editor:

  ```json
  {
    "chat.plugins.marketplaces": ["OWNER/REPO"]
  }
  ```

- Cursor Team/Enterprise can use Dashboard → Plugins → Add Marketplace → Import from Repo. Cursor detects the root Agent Plugins `plugin.json` for entries referenced by `.cursor-plugin/marketplace.json`.

- Grok Build registers a marketplace that already has `.grok-plugin/marketplace.json`:

  ```bash
  grok plugin marketplace add OWNER/REPO
  ```

`install-repo` performs only current-user Marketplace registration or VS Code configuration and,
when `--plugin` is given, plugin installation through the Claude Code, Codex, or DSH CLI. It does not
push or publish a Git repository, build or modify the source, install a missing client CLI, import
into Cursor automatically, or install plugins without an explicit `--plugin`. `release-local` only
creates a checked local directory and tar archive.

## DSH Bundles and Market Index

DSH's installable unit is a **bundle** (`package.json` with `dsh.bundle.patch` plus a
`cordis.patch.yml`), and its marketplace is a separate format-1 JSON index. Declaring
`platform.dsh` makes `build` generate those artifacts from the same `plugin.yaml`:

```bash
npx agent-plugkit build --all
npx agent-plugkit index
```

For a plugin with `platform.dsh` and skills/MCP:

- `plugins/<name>/package.json` declares `dsh.bundle.patch`, `engines.dsh`, and the npm-facing package fields.
- `plugins/<name>/cordis.patch.yml` inserts one `@deepseek-ai/dsh-mcp-client` row per MCP server and, when skills exist, one provider row.
- `plugins/<name>/lib/skill-provider.js` and `lib/skill-manifest.json` expose `skills/<name>/SKILL.md` through `ctx.skills.registerProvider`; the provider has no npm dependencies and reads the skill body at call time.
- `dsh-market.json` is generated only for plugins with `platform.dsh.release`; npm and Git sources are both supported. A Git source is pinned by commit and optional package path, exactly as DSH's format requires.

Skill candidates use DSH's bundled precedence (`rank: 600`). Changes to skill frontmatter
require a rebuild; source revisions are checked before committing the generated metadata.
`index` requires the complete bundle to match the current declaration and skill metadata.
Changing `bundle.patch` cannot overwrite an existing file unless it is the previously generated
patch, and it cannot target source files or other platform artifacts. Moving the patch or
removing DSH support cleans up the previous path recorded in the generated `package.json`,
including custom paths such as `config/dsh.yml`. Local installation authorizes the package,
patch, skill provider and skill manifest paths, rejecting symlinks in files or parent directories. Streamable HTTP MCP endpoints retain their query parameters.

Install bundles into a DSH profile through the unified `install-repo` entry point:

```bash
npx agent-plugkit install-repo /path/to/marketplace --agent dsh --plugin my-plugin --dsh-profile web
npx agent-plugkit install-repo owner/repo --agent dsh --plugin my-plugin --dsh-profile web
npx agent-plugkit install-repo https://github.com/owner/repo --agent dsh --plugin my-plugin \
  --dsh-profile web --dsh-commit <sha> --dsh-path packages/my-plugin
```

DSH's target has no marketplace-registration step: `--plugin` is required, and the command runs
DSH's documented `dsh plugin --profile <profile> add <bundle>`. Without `--plugin`, the DSH target
reports `[需手动]` and tells the user to add the repository's `dsh-market.json` in DSH Web's
**Custom plugin markets** (the experimental plugin market bundle must be enabled). Git sources
cannot be enumerated without cloning, so they require explicit `--plugin`; without `--dsh-commit`
the command resolves `HEAD` with `git ls-remote` and installs a commit-pinned
`git+<repo>.git#<sha>&path:/plugins/<plugin>` spec.

## Importing an Existing Skill

`agent-plugkit import-skill <source-dir> [plugin-name]` turns a skill that already exists on disk into a new, single-skill plugin — no template placeholders to fill in by hand.

```bash
npx agent-plugkit import-skill ~/.claude/skills/dataviz
npx agent-plugkit import-skill ~/.claude/skills/dataviz custom-name --description "..." --author "..."
```

- **One skill in, one plugin out.** It always creates a brand-new plugin (`plugins/<name>/`); it does not add a skill to an existing plugin and does not import multiple skills in one call.
- **Two local source shapes are accepted**: a directory containing `SKILL.md` directly, or an existing plugin-shaped directory with a `skills/` subfolder — when that subfolder holds exactly one skill, it is selected automatically. Pointing at a single `SKILL.md` file or a remote git/npm source is not supported.
- **`SKILL.md` is copied byte-for-byte and never rewritten.** `plugin.yaml` metadata (`name`, `description`, `argument-hint`) is derived from the source `SKILL.md` frontmatter, with `[plugin-name]`, `--description`, and `--author` as explicit overrides. Any mismatch between the frontmatter and the derived plugin name is reported as a warning, not silently fixed by editing the source file.
- Like `init` and `add`, it only prints next-step guidance (`build` / `validate`) — it does not run them automatically.

## Generated Artifacts

`agent-plugkit build` writes plugin-level artifacts:

- `plugins/**/plugin.json`
- `plugins/**/mcp.json` (when MCP servers are declared)
- `plugins/**/.claude-plugin/plugin.json`
- `plugins/**/.codex-plugin/plugin.json`
- `plugins/**/.mcp.json`
- `plugins/**/.lsp.json`
- `plugins/**/hooks/hooks.json`
- `plugins/**/package.json` (when `platform.dsh` is declared)
- `plugins/**/cordis.patch.yml` (when `platform.dsh` is declared)
- `plugins/**/lib/skill-provider.js` and `lib/skill-manifest.json` (when DSH skills are declared)

`agent-plugkit index` writes marketplace-level artifacts:

- `.github/plugin/marketplace.json`
- `.cursor-plugin/marketplace.json`
- `.claude-plugin/marketplace.json`
- `.agents/plugins/marketplace.json`
- `.grok-plugin/marketplace.json`
- `marketplace.json`
- `plugins/CATALOG.md`
- `dsh-market.json` (when at least one plugin has `platform.dsh.release`)

Generated files should be regenerated, not edited by hand.

## Recommended Scripts

`agent-plugkit init-repo` writes scripts like these:

```json
{
  "scripts": {
    "mp": "npx agent-plugkit",
    "validate:plugins": "npx agent-plugkit validate --all",
    "build:plugins": "npx agent-plugkit build --all",
    "build:index": "npx agent-plugkit index",
    "build:all": "npm run build:plugins && npm run build:index",
    "ci:local": "npm run build:all && npm run validate:plugins",
    "release:local": "npm run ci:local && npx agent-plugkit release-local"
  }
}
```

## Official Marketplace

Curated plugins and generated client indexes are maintained separately in
[`agent-plugkit/plugkit-marketplace`](https://github.com/agent-plugkit/plugkit-marketplace). This CLI repository does
not contain or build that catalog; its integration tests create isolated temporary marketplaces.

## Development

```bash
npm install
npm run build
npm test
npm run pack:cli
npm run check:public
```

The public contract is the CLI, `marketplace.yaml`, `plugin.yaml`, and generated marketplace artifacts. Internal TypeScript functions are intentionally not documented as a Node library API yet (see [ADR-0001](https://github.com/agent-plugkit/agent-plugkit/blob/main/docs/adr/0001-cli-only-public-contract.md)).

## Project Docs

- [`AGENTS.md`](https://github.com/agent-plugkit/agent-plugkit/blob/main/AGENTS.md) — repository rules, architecture boundaries, and definition of done.
- [`docs/architecture/overview.md`](https://github.com/agent-plugkit/agent-plugkit/blob/main/docs/architecture/overview.md) — layering, invariants, and known debt.
- [`docs/product/`](https://github.com/agent-plugkit/agent-plugkit/tree/main/docs/product) — positioning, roadmap, and risks.
- [`docs/release/`](https://github.com/agent-plugkit/agent-plugkit/tree/main/docs/release) — release plan and gates.
