# agent-plugkit

`agent-plugkit` builds plugin marketplaces for AI coding agents from standard
[Agent Plugins](https://agent-plugins.org/specification). You write each plugin once, with Skills,
MCP servers, and hooks in the standard format. The CLI checks it, generates what a client still needs
to run it, and writes the marketplace index for Claude Code, Codex, Cursor, Grok, GitHub Copilot,
VS Code, and DSH.

## Quick start

You need Node.js 20 or later.

```bash
npx agent-plugkit init my-marketplace --owner "Acme"
npx agent-plugkit new release-notes
npx agent-plugkit validate
npx agent-plugkit build
```

`init` creates `marketplace.yaml` in the current directory, and `new` creates the plugin in
`plugins/release-notes/`. After `build`, commit everything, including the generated files, and push.
Anyone with access to the repository can then install from it:

```bash
npx agent-plugkit install OWNER/REPO --agent claude --plugin release-notes
```

## Commands

| Command | What it does |
| --- | --- |
| `init [name] [--owner <name>] [--no-plugkit]` | Creates a marketplace. It includes the `plugkit` plugin, which teaches agents to maintain it, unless you pass `--no-plugkit` |
| `new <name> [--hooks]` | Creates a plugin in `plugins/` and adds it to `marketplace.yaml` |
| `validate [path]` | Checks the marketplace, or only the plugin at `path`, and shows what each client gets |
| `build [--check]` | Writes the generated plugins and indexes. `--check` writes nothing and fails if they are out of date |
| `update [name]` | Moves plugins from other repositories to the latest commit of the branch or tag they follow |
| `install <source>` | Registers a marketplace with clients and installs plugins from it |

Commands look for `marketplace.yaml` in the current directory and its parents. Pass `--root <dir>` to
start somewhere else. Messages are in Chinese.

## Writing a plugin

```text
plugins/my-plugin/
├── plugin.json               name, version, description, …
├── skills/<name>/SKILL.md
├── mcp.json                  MCP servers
├── hooks.json                needs version 1.1.0
├── assets/icon.png           needs version 1.1.0
└── io.github.agent-plugkit/  content for one client only
```

Only `plugin.json` is required. All of these files follow the
[specification](https://agent-plugins.org/specification), and the JSON files must declare the same
version. Use 1.0.0 unless the plugin has hooks. Codex only accepts 1.0.0, so a 1.1.0 plugin needs a
second copy for it. Codex versions before 0.146.0 can't read standard plugins at all.

Everything in a plugin is published, including the `env` and `headers` of MCP servers. Keep
credentials out of it.

### What each client gets

A client uses your plugin directory directly if it can. Otherwise `build` generates a copy for it in
`generated/<client>/<plugin>/`.

| Client | Uses your directory when | What its generated copy adds |
| --- | --- | --- |
| Claude Code | the plugin only has Skills | `.claude-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json` |
| Cursor | the plugin only has Skills | `.cursor-plugin/plugin.json`, `mcp.json`, `hooks/hooks.json` |
| Grok | the plugin only has Skills | `.grok-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json` |
| Codex | the plugin declares 1.0.0 | a 1.0.0 `plugin.json`, with hooks and 1.1.0 fields under `extensions["com.openai"]` |
| Copilot, VS Code | always | |
| DSH | never | a DSH bundle, if the plugin has a [`dsh.json`](#dsh) |

A client also gets a copy if you wrote [content for that client](#content-for-one-client), or if it
would reject something in `plugin.json`, such as a dot in the name for Grok. What it would reject is
changed or left out of the copy and the index, and `validate` tells you what.

If your directory already contains a native manifest for Claude Code, Cursor, or Grok, such as
`.claude-plugin/plugin.json`, that client uses your directory as it is and only loads what that manifest
covers. `validate` warns you if it would miss your standard hooks or MCP servers. Codex goes by
`plugin.json` even if there is a `.codex-plugin/plugin.json`.

### Hooks

Claude Code, Codex, Cursor, and Grok can't run standard hooks themselves. Their copies include a
script, `runtime.mjs`, that turns the client's event into the standard input, runs your handler, and
turns its output back into what the client expects.

Each handler can have two hints:

```json
{
  "command": "node",
  "args": ["hooks/check.mjs"],
  "extensions": {
    "io.github.agent-plugkit": { "timeout": 10, "statusMessage": "Checking the command" }
  }
}
```

`timeout` is a whole number of seconds. The default is 30 for `SessionStart`, `UserPromptSubmit`, and
`PreToolUse`, and 600 for `PostToolUse` and `Stop`. `statusMessage` is shown in Claude Code and Codex.

A hook that fails, times out, or can't start does not block anything. If a check has to block when it
fails, write it as a native hook in the client's extension directory, with `onFailure: "block"` in
Claude Code (2.1.295 or later) or `failClosed` in Cursor and Grok.

Clients differ in what their hooks can do:

- **Claude Code** has to be version 2.1.139 or later. In the names of MCP tools, it replaces everything
  except letters, digits, `-`, and `_` with `_` before your hook sees them.
- **Codex** runs a plugin's hooks after the user trusts them in `/hooks`, and asks again when the plugin
  changes. A hook can't approve a tool call. Shell results arrive without a `tool_profile`, and there is
  no event when an MCP tool fails. MCP tool names change as in Claude Code, and `-` becomes `_` as well.
- **Grok** ignores `additional_context` from `SessionStart` and `UserPromptSubmit`. If a hook allows a tool
  call, Grok still asks the user when it normally would.
- **VS Code** doesn't run hooks in local mode. Copilot CLI does.
- **DSH** has no hooks.

### MCP servers

Claude Code, Cursor, and Grok don't support everything the standard allows for stdio servers, such as
`cwd`, `${PLUGIN_DATA}`, or commands inside the plugin. Their copies start these servers through
`runtime.mjs` too. Two kinds of server don't need it:

- remote servers
- servers started with `uvx`, `pipx`, `bunx`, `docker`, or `podman` that don't refer to the plugin's files.
  The client chooses their working directory, and Cursor doesn't give them `PLUGIN_DATA`

### Node.js on users' machines

Anyone who installs a plugin that uses `runtime.mjs` needs Node.js 18 or later on their `PATH`. Without
it, the hooks have no effect and those MCP servers don't start. Plugins that only have Skills don't need
Node.js. `validate` tells you which plugins do.

### Content for one client

Use the `io.github.agent-plugkit/` directory for what the standard doesn't cover, such as Claude Code
subagents or LSP servers:

```text
io.github.agent-plugkit/
├── claude/      .claude-plugin/plugin.json, .mcp.json, hooks/hooks.json, agents/, .lsp.json, …
├── codex/       plugin.json, mcp.json, hooks/hooks.json, …
├── copilot/     plugin.json, mcp.json, com.github.copilot/, …
├── cursor/      .cursor-plugin/plugin.json, mcp.json, hooks/hooks.json, rules/, …
├── grok/        .grok-plugin/plugin.json, .mcp.json, hooks/hooks.json, …
└── dsh.json
```

Lay out each directory the way that client lays out its own plugins, and write hooks in its own format.
`build` puts the directory on top of the client's copy: JSON files are merged by key and your values win,
lists of hooks are added to the end, and any other file replaces the one with the same name. Everything
outside this directory goes to every client.

If a client has an official namespace, such as `com.openai` for Codex or `com.github.copilot` for
Copilot, use that where you can. It also works for people who install your plugin directory without this
CLI.

In a 1.0.0 plugin, `extensions["com.openai"].interface` replaces everything Codex would otherwise show
from the standard fields. If you add it, include `shortDescription` and `developerName` too.

## marketplace.yaml

```yaml
name: my-marketplace
displayName: My Marketplace
description: Plugins for our team
owner: { name: Acme }
plugins:
  - source: ./plugins/release-notes
    category: Writing
  - source: github:someone/their-repo
    path: plugins/linter
    ref: v1.4.0
    sha: 9c1e0d5b8f3a4c7e6d2b1a0f9e8d7c6b5a493827   # written by `update`
    clients: [claude, codex]
    index:
      codex: { policy: { installation: INSTALLED_BY_DEFAULT } }
```

| Field | Meaning |
| --- | --- |
| `source` | A directory in this repository (`./…`, or `.` if the repository itself is the plugin), `github:owner/repo`, or an HTTPS or SSH Git URL |
| `path` | The plugin's directory in the other repository. Defaults to its root |
| `ref` | The branch or tag to follow. Defaults to the default branch |
| `sha` | The commit to use, written by `update` |
| `category` | Shown in client indexes |
| `clients` | Which clients get the plugin: `claude`, `codex`, `cursor`, `grok`, `copilot`, `dsh`. Defaults to all |
| `index` | Extra fields for the plugin's entry in a client's index |

### Plugins from other repositories

Run `agent-plugkit update` after adding one. It looks up the commit and writes it to `sha`, keeping your
comments. `build` only uses that commit, so the result doesn't change until you run `update` again. To
update one plugin, pass the last part of its `path`, or its repository name.

Repositories are fetched with your own `git` and its credentials, so private ones work if your machine
and CI can access them.

A client's index points to the other repository if it can. If the plugin needs a generated copy, or the
index can't point there, the copy goes into your repository. Grok can't refer to a subdirectory, and
Cursor needs a URL that ends in `.git`. `build` lists the plugins it copied. Check that list before you
push to a public repository. Copies don't include submodules or the contents of Git LFS files.

## Generated files

`build` writes these files and removes the ones it no longer needs. Commit them, and don't edit them by
hand:

- `generated/`
- `.claude-plugin/marketplace.json`
- `.agents/plugins/marketplace.json` (Codex)
- `.cursor-plugin/marketplace.json`
- `.grok-plugin/marketplace.json`
- `.github/plugin/marketplace.json` (Copilot and VS Code)
- `dsh-market.json`

`build` takes over the whole `generated/` directory. If it already contains files from another tool,
`build` stops until you move them.

On Windows, Git doesn't notice which files are executable. If a generated file has to be, `build` prints
the `git add --chmod=+x` command to run before you commit. File names that a shell could misread are not
in the command. `build` lists them separately, and you have to quote them yourself.

In CI, run `npx agent-plugkit build --check` to catch files that are out of date.

## Installing a marketplace

```bash
npx agent-plugkit install OWNER/REPO                                  # choose clients from a list
npx agent-plugkit install OWNER/REPO --agent claude --agent codex
npx agent-plugkit install OWNER/REPO --agent claude --plugin release-notes
npx agent-plugkit install /path/to/marketplace --all
```

The source can be a local directory, `owner/repo`, or an HTTPS or SSH Git URL. URLs with embedded
credentials are rejected. A local directory must already be built: `install` never changes the source.

Clients are `claude`, `codex`, `grok`, `copilot`, `vscode`, `cursor`, and `dsh`. Without `--agent` or
`--all`, the CLI asks which ones to use, so scripts have to pass one of them.

| Client | Registering | `--plugin` |
| --- | --- | --- |
| Claude Code | `claude plugin marketplace add` | `claude plugin install <plugin>@<marketplace>` |
| Codex | `codex plugin marketplace add` | `codex plugin add <plugin>@<marketplace>` |
| Grok, Copilot | `plugin marketplace add` of their CLI | manual |
| VS Code | adds the source to your user `settings.json` | manual |
| Cursor | manual: a Team or Enterprise administrator uses Dashboard → Plugins → Add Marketplace → Import from Repo | manual |
| DSH | has no such step | `dsh plugin add`, see [DSH](#dsh) |

Pass only the plugin's name. The CLI finds the marketplace's name in the client's list by comparing
sources. For a local directory it compares real paths, and for GitHub it treats `owner/repo`, HTTPS, and
SSH as the same. A marketplace that is already registered is skipped, so you can run the same command
again.

One client failing doesn't stop the others. Each result has a label: `[完成]` done, `[缺少 CLI]` client
not installed, `[需手动]` manual step needed, `[失败]` failed, `[中断]` interrupted.

| Exit code | Meaning |
| --- | --- |
| `0` | Everything you asked for was done |
| `2` | At least one client is done, and at least one is not |
| `1` | Nothing was done, or the arguments were wrong |
| `130` | Interrupted |

### VS Code settings

For VS Code, `install` turns on `chat.plugins.enabled` and adds the source to
`chat.plugins.marketplaces`. It keeps your comments, formatting, and other settings. If the file isn't
valid JSONC, or changes while it is being updated, the CLI stops without overwriting it.

There is one gap. Node.js can't replace a file only if it is unchanged, so an edit saved in the instant
between the last check and the replacement can be lost. If the CLI reports a failure, look at the file
before you retry.

## DSH

DSH doesn't read `plugin.json`. It installs bundles, which are npm-style packages. To get one, add
`io.github.agent-plugkit/dsh.json` to the plugin:

```json
{
  "package": "@acme/release-notes",
  "title": { "en": "Release notes" },
  "labels": ["writing"],
  "engines": { "dsh": ">=0.3.0-rc.4 <0.4.0" },
  "release": {
    "source": { "type": "npm" },
    "publishTimestamp": 1760000000
  }
}
```

Only `engines` is required. You can also set `description` and `icon`. What you leave out comes from
`plugin.json`, where `version` has to be a full version number such as `1.2.0`. `build` writes the bundle
to `generated/dsh/<plugin>/`.

Plugins with a `release` are also listed in `dsh-market.json`. The `source` is where that version was
published: `npm`, optionally with a `registry`, or `git` with a `url` and `commit`.

DSH supports Skills and MCP servers, but not SSE servers or servers that refer to the plugin's files.
`validate` reports those as errors.

To install a bundle into a DSH profile:

```bash
npx agent-plugkit install /path/to/marketplace --agent dsh --plugin release-notes
npx agent-plugkit install OWNER/REPO --agent dsh --plugin release-notes --dsh-profile web
```

The profile defaults to `web`. For a Git source, the CLI pins the latest commit and expects the bundle in
`generated/dsh/<plugin>`. Use `--dsh-commit` and `--dsh-path` to change that. To browse a marketplace
instead, add the URL of its `dsh-market.json` under **Custom plugin markets** in DSH Web.

A bundle runs inside DSH. For a local directory, the CLI therefore builds the bundle again in memory and
refuses to install one that is different. An extra file counts too, even if Git ignores it. If the plugin
comes from another repository, the check can mean fetching its pinned commit. When the CLI can't get the
plugin, it doesn't install the bundle either.

## Scope

The CLI, `marketplace.yaml`, `dsh.json`, and the generated files are the public interface. There is no
Node.js API. `agent-plugkit` doesn't sync rules between agents and isn't a plugin catalog. Our own
plugins are in [plugkit-marketplace](https://github.com/agent-plugkit/plugkit-marketplace).

To work on the CLI itself, see the
[repository](https://github.com/agent-plugkit/agent-plugkit) and its
[architecture notes](https://github.com/agent-plugkit/agent-plugkit/blob/main/docs/architecture/overview.md).
