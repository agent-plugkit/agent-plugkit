/**
 * 各客户端与标准之间的差异。客户端追上标准后改这张表，对应的适配包就不再生成。
 * 依据是 2026-12 的客户端源码、官方文档和真实 hook 输入。
 */

import type { FileTree } from '../infrastructure/file-tree.js';
import type { HookEvent, SpecVersion } from '../schema/agent-plugins.js';
import { NAMESPACE, type PackageClient } from '../schema/extension.js';

interface HookLayout {
  /** 标准事件对应的原生事件；失败的工具调用在多数客户端是另一个事件。 */
  readonly events: Readonly<Record<HookEvent, readonly string[]>>;
  /** 按客户端的写法调用运行时。argument 是 `hook <event> <index>` 这几个参数。 */
  readonly handler: (argument: readonly string[]) => Record<string, unknown>;
  /** 是否支持运行时显示状态文字。 */
  readonly statusMessage: boolean;
  /** 由「原生事件 → 处理器」组成客户端的 hooks 配置。 */
  readonly document: (events: Readonly<Record<string, unknown[]>>) => Record<string, unknown>;
}

/** 有自己插件格式、不认识标准 mcp.json 和 hooks.json 的客户端。hooks 都写在 HOOKS_FILE。 */
interface NativeLayout {
  readonly manifest: string;
  /** 插件目录里没有这份清单时，市场条目就是清单。 */
  readonly manifestOptional?: true;
  /** 插件名里不能有点号。 */
  readonly dotlessName?: true;
  /** 清单里可以写图标。 */
  readonly logo?: true;
  readonly mcp: string;
  /** 配置里会被替换成插件目录的变量。 */
  readonly root: string;
  /** 配置里会被替换成插件数据目录的变量；Cursor 没有。 */
  readonly data?: string;
  /** 运行时从这个环境变量取数据目录，但客户端不会自己传给 MCP 进程，要由配置传入。 */
  readonly dataEnv?: string;
  readonly remote: (type: 'streamable-http' | 'sse') => Record<string, unknown>;
}

export interface Target {
  readonly name: string;
  /** 市场索引在仓库里的位置。 */
  readonly index: string;
  /** 客户端能直接加载的标准版本。 */
  readonly versions: readonly SpecVersion[];
  readonly native?: NativeLayout;
  /** 需要运行时桥接 hooks 的客户端。 */
  readonly hooks?: HookLayout;
  /**
   * 与标准不同、作者应当知道的地方，由 validate 在用到时列出：hooks 是用了 hooks 时的整体说明，
   * 事件名是用了那个事件时的说明，version 是没用 hooks 却声明了它不认识的版本，dependencies 是
   * 整个仓库就是插件、又带有 package.json 和 lockfile。
   */
  readonly limits?: Readonly<
    Partial<Record<HookEvent | 'hooks' | 'version' | 'dependencies', string>>
  >;
}

/** 适配包里运行时脚本的位置。 */
export const RUNTIME_PATH = `${NAMESPACE}/runtime.mjs`;

/** Claude Code、Cursor 和 Grok 的 hooks 文件。Codex 也有这个文件，但要写进清单才会加载。 */
export const HOOKS_FILE = 'hooks/hooks.json';

/** Codex 自己的清单。它遇到标准清单时仍以标准清单为准，只从这里补充一部分内容。 */
export const CODEX_MANIFEST = '.codex-plugin/plugin.json';

/** 不经 shell 直接启动 node：路径里有空格也不用转义，Windows 上同样可用。 */
const spawned =
  (root: string): HookLayout['handler'] =>
  (argument) => ({ type: 'command', command: 'node', args: [`${root}/${RUNTIME_PATH}`, ...argument] });

const CLAUDE_EVENTS: HookLayout['events'] = {
  SessionStart: ['SessionStart'],
  UserPromptSubmit: ['UserPromptSubmit'],
  PreToolUse: ['PreToolUse'],
  PostToolUse: ['PostToolUse', 'PostToolUseFailure'],
  Stop: ['Stop'],
};

/** Claude Code 的格式：处理器外面多一层 matcher 分组，不写 matcher 表示全部匹配。 */
const grouped: HookLayout['document'] = (events) => ({
  hooks: Object.fromEntries(
    Object.entries(events).map(([event, handlers]) => [event, [{ hooks: handlers }]]),
  ),
});

/** hook 输入里只有改写过的工具名，无从得知原名。 */
const CLAUDE_MCP_NAMES = 'MCP 工具名里字母、数字、"-" 以外的字符都是 "_"';
const CODEX_MCP_NAMES = 'MCP 工具名里字母、数字以外的字符都是 "_"，包括 "-"';

export const TARGETS: Readonly<Record<PackageClient, Target>> = {
  claude: {
    name: 'Claude Code',
    index: '.claude-plugin/marketplace.json',
    versions: [],
    native: {
      manifest: '.claude-plugin/plugin.json',
      manifestOptional: true,
      mcp: '.mcp.json',
      root: '${CLAUDE_PLUGIN_ROOT}',
      data: '${CLAUDE_PLUGIN_DATA}',
      remote: (type) => ({ type: type === 'sse' ? 'sse' : 'http' }),
    },
    hooks: {
      events: CLAUDE_EVENTS,
      document: grouped,
      statusMessage: true,
      handler: spawned('${CLAUDE_PLUGIN_ROOT}'),
    },
    limits: {
      PreToolUse: CLAUDE_MCP_NAMES,
      PostToolUse: CLAUDE_MCP_NAMES,
      dependencies: '仓库根目录有 package.json 和 lockfile，安装插件时会一并安装其中的依赖',
    },
  },
  codex: {
    name: 'Codex',
    index: '.agents/plugins/marketplace.json',
    versions: ['1.0.0'],
    hooks: {
      events: { ...CLAUDE_EVENTS, PostToolUse: ['PostToolUse'] },
      document: grouped,
      statusMessage: true,
      handler: (argument) => ({
        type: 'command',
        command: `node "$PLUGIN_ROOT/${RUNTIME_PATH}" ${argument.join(' ')}`,
        // Windows 上通常由 PowerShell 执行，它不认 %…%；${…} 会先被 Codex 换成路径，与 shell 无关。
        commandWindows: `node "\${PLUGIN_ROOT}/${RUNTIME_PATH}" ${argument.join(' ')}`,
      }),
    },
    limits: {
      hooks: 'hooks 要由使用者在 /hooks 里信任后才会执行，插件更新后要重新信任',
      PreToolUse: `不能主动放行，allow 按无意见处理；${CODEX_MCP_NAMES}`,
      PostToolUse: `拿不到 shell 命令是否成功，因此没有 tool_profile；MCP 工具报错时不触发；${CODEX_MCP_NAMES}`,
      version:
        '只认 1.0.0，所以多生成了一份副本；没用到 hooks 时可以改回 1.0.0，' +
        '把展示字段写进 extensions["com.openai"].interface',
    },
  },
  cursor: {
    name: 'Cursor',
    index: '.cursor-plugin/marketplace.json',
    versions: [],
    native: {
      manifest: '.cursor-plugin/plugin.json',
      logo: true,
      mcp: 'mcp.json',
      root: '${CURSOR_PLUGIN_ROOT}',
      remote: () => ({}),
    },
    hooks: {
      events: {
        SessionStart: ['sessionStart'],
        UserPromptSubmit: ['beforeSubmitPrompt'],
        PreToolUse: ['preToolUse'],
        PostToolUse: ['postToolUse', 'postToolUseFailure'],
        Stop: ['stop'],
      },
      document: (events) => ({ version: 1, hooks: events }),
      statusMessage: false,
      handler: (argument) => ({
        command: `node "\${CURSOR_PLUGIN_ROOT}/${RUNTIME_PATH}" ${argument.join(' ')}`,
      }),
    },
  },
  grok: {
    name: 'Grok',
    index: '.grok-plugin/marketplace.json',
    versions: [],
    native: {
      manifest: '.grok-plugin/plugin.json',
      dotlessName: true,
      mcp: '.mcp.json',
      root: '${GROK_PLUGIN_ROOT}',
      data: '${GROK_PLUGIN_DATA}',
      dataEnv: 'GROK_PLUGIN_DATA',
      remote: (type) => ({ type: type === 'sse' ? 'sse' : 'http' }),
    },
    hooks: {
      events: CLAUDE_EVENTS,
      document: grouped,
      // Grok 把非空的 statusMessage 记成加载错误。
      statusMessage: false,
      handler: spawned('${GROK_PLUGIN_ROOT}'),
    },
    limits: {
      SessionStart: '追加的上下文会被忽略',
      UserPromptSubmit: '追加的上下文会被忽略，只能拒绝提示词',
      PreToolUse: 'allow 只表示不拦截，该询问使用者的仍会询问',
    },
  },
  copilot: {
    name: 'Copilot / VS Code',
    index: '.github/plugin/marketplace.json',
    versions: ['1.0.0', '1.1.0'],
    limits: { hooks: 'hooks 只有 Copilot CLI 会执行，VS Code 的本地模式不会' },
  },
};

/**
 * 源包自带的原生清单。有它说明作者已经为这个客户端适配过，直接引用即可。
 * Codex 和 Copilot 不算：它们以标准清单为准。
 */
export function ownManifest(files: FileTree, client: PackageClient): string | undefined {
  const manifest = TARGETS[client].native?.manifest;
  return manifest !== undefined && files.has(manifest) ? manifest : undefined;
}
