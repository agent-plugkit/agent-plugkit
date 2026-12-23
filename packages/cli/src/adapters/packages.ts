/**
 * 把标准插件包变成某个客户端能完整使用的适配包。客户端本来就能用源包时返回 undefined，
 * 市场索引直接引用源包。
 */

import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import type { Plugin } from '../application/load-plugin.js';
import { CommandError } from '../core/errors.js';
import { resource } from '../core/resources.js';
import { jsonFile, subtree, type FileTree } from '../infrastructure/file-tree.js';
import {
  HOOK_EVENTS,
  ICON,
  schemaId,
  type HookEvent,
  type Hooks,
  type McpServer,
  type PluginManifest,
  type StdioServer,
} from '../schema/agent-plugins.js';
import { NAMESPACE, hookHints, type PackageClient } from '../schema/extension.js';
import { applyOverlay, merge, readObject } from './overlay.js';
import {
  CODEX_MANIFEST,
  HOOKS_FILE,
  RUNTIME_PATH,
  TARGETS,
  ownManifest,
  type Target,
} from './targets.js';

type Json = Record<string, unknown>;

/** 转换 hooks 输入输出、补齐 MCP 启动语义的 Node 脚本，原样随适配包分发。 */
const RUNTIME = readFileSync(resource('runtime/runtime.mjs'));

/** 作者没写 timeout 时使用的秒数。各家默认值差别很大（Grok 的 PreToolUse 只有 5 秒），所以总是写出。 */
const DEFAULT_TIMEOUT: Readonly<Record<HookEvent, number>> = {
  SessionStart: 30,
  UserPromptSubmit: 30,
  PreToolUse: 30,
  PostToolUse: 600,
  Stop: 600,
};

export function adaptPlugin(
  plugin: Plugin,
  client: PackageClient,
  marketplace: string,
): FileTree | undefined {
  const target = TARGETS[client];
  const extension = `${NAMESPACE}/${client}`;
  const layer = subtree(plugin.files, extension);
  if (layer.size === 0 && (ownManifest(plugin.files, client) || usesSource(plugin, client))) {
    return undefined;
  }

  const files = sharedFiles(plugin);
  const bridged: { hooks?: Hooks; mcpServers?: Record<string, StdioServer> } = {};
  if (target.native) {
    files.set(target.native.manifest, jsonFile(nativeManifest(plugin, client)));
    const servers = Object.entries(plugin.servers);
    if (servers.length > 0) {
      const mcpServers = servers.map(([name, server]) => {
        if (server.type !== 'stdio' || startsAnywhere(server)) {
          return [name, directServer(server, target.native!)];
        }
        const { extensions: _, ...rest } = server;
        bridged.mcpServers = { ...bridged.mcpServers, [name]: rest };
        return [name, bridgedServer(name, target.native!)];
      });
      files.set(target.native.mcp, jsonFile({ mcpServers: Object.fromEntries(mcpServers) as Json }));
    }
  } else {
    const own = client === 'codex' ? [CODEX_MANIFEST] : [];
    for (const name of ['plugin.json', 'mcp.json', 'hooks.json', ...own]) {
      const entry = plugin.files.get(name);
      if (entry) files.set(name, entry);
    }
  }

  let hooks: Json | undefined;
  if (target.hooks && Object.keys(plugin.hooks).length > 0) {
    bridged.hooks = plugin.hooks;
    hooks = nativeHooks(plugin.hooks, target.hooks);
    if (target.native) files.set(HOOKS_FILE, jsonFile(hooks)); // Codex 的写进清单
  }

  if (bridged.hooks || bridged.mcpServers) {
    files.set(RUNTIME_PATH, { bytes: RUNTIME, executable: false });
    files.set(
      RUNTIME_PATH.replace('.mjs', '.json'),
      jsonFile(runtimeConfig(plugin, client, marketplace, bridged)),
    );
  }
  const adapted = applyOverlay(files, layer, extension);
  if (client === 'codex') lowerToCodex(adapted, hooks, plugin.files);
  return adapted;
}

/** 作者写了、但这个客户端不会读的文件，每条说明该怎么办。 */
export function unreadFiles({ files, hooks, servers }: Plugin, client: PackageClient): string[] {
  const { name, native } = TARGETS[client];
  if (native && ownManifest(files, client)) {
    const own = readObject(files.get(native.manifest)) ?? {};
    const unread = {
      'hooks.json': Object.keys(hooks).length > 0 && !own.hooks && !files.has(HOOKS_FILE),
      'mcp.json': Object.keys(servers).length > 0 && !own.mcpServers && !files.has(native.mcp),
    };
    return Object.entries(unread).flatMap(([file, missing]) =>
      missing
        ? `${name} 只看插件自带的 ${native.manifest}，不会读 ${file}；删掉这份清单就会改用生成的适配包`
        : [],
    );
  }
  // 扩展目录按客户端自己的布局写。标准的文件名和 Codex 旧格式的 .mcp.json 容易放错。
  const places: Record<string, string> = native
    ? { 'plugin.json': native.manifest, 'mcp.json': native.mcp, 'hooks.json': HOOKS_FILE }
    : client === 'codex'
      ? { '.mcp.json': 'mcp.json', 'hooks.json': HOOKS_FILE }
      : {};
  const extension = `${NAMESPACE}/${client}`;
  return Object.entries(places).flatMap(([file, place]) =>
    file !== place && files.has(`${extension}/${file}`)
      ? `${extension}/${file}: ${name} 不读这个文件，请按它的格式写在 ${extension}/${place}`
      : [],
  );
}

/** 不需要补任何东西：标准客户端看版本；原生客户端要求只含 Skills，并且能原样接受源包的清单。 */
function usesSource(plugin: Plugin, client: PackageClient): boolean {
  const { native, versions } = TARGETS[client];
  if (!native) return versions.includes(plugin.specVersion);
  if (Object.keys({ ...plugin.servers, ...plugin.hooks }).length > 0) return false;
  if (native.manifestOptional) return true;
  const { logo: _, ...manifest } = nativeManifest(plugin, client);
  return Object.entries(manifest).every(
    ([key, value]) => value === plugin.manifest[key as keyof typeof plugin.manifest],
  );
}

/** 与客户端无关的文件：去掉标准清单、本框架的扩展目录和各家的原生配置，免得同一份配置被加载两次。 */
export function sharedFiles({ files }: Plugin): FileTree {
  const configuration = new Set([
    'plugin.json',
    'mcp.json',
    'hooks.json',
    HOOKS_FILE,
    CODEX_MANIFEST,
    ...Object.values(TARGETS).flatMap(({ native }) => (native ? [native.manifest, native.mcp] : [])),
  ]);
  return new Map(
    [...files].filter(([path]) => !configuration.has(path) && !path.startsWith(`${NAMESPACE}/`)),
  );
}

export function iconOf(files: FileTree): string | undefined {
  const icons = [...files.keys()].filter((path) => ICON.test(path));
  return icons.find((path) => path.endsWith('.png')) ?? icons[0];
}

/**
 * 各客户端对清单的要求比标准严，不符合就拒绝整个插件：Grok 的名字不能有点号，Claude Code 和
 * Cursor 要求 author.name，链接和邮箱也要合法。不合要求的可选字段略去，由 manifestNotes 告诉作者。
 */
export function nativeManifest({ manifest, files }: Plugin, client: PackageClient): Json {
  const { dotlessName, logo } = TARGETS[client].native ?? {};
  const url = (value?: string): string | undefined =>
    value !== undefined && URL.canParse(value) ? value : undefined;
  const { author } = manifest;
  const reachable = author?.email === undefined || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(author.email);
  return {
    name: dotlessName ? manifest.name.replaceAll('.', '-') : manifest.name,
    displayName: manifest.displayName,
    version: manifest.version,
    description: manifest.description,
    author: author?.name ? (reachable ? author : { name: author.name, url: author.url }) : undefined,
    homepage: url(manifest.homepage),
    repository: url(manifest.repository),
    license: manifest.license,
    keywords: manifest.keywords,
    logo: logo ? iconOf(files) : undefined,
  };
}

/** plugin.json 里写了、但没有原样带给客户端的内容。adapted 是适配包，直接引用源包时没有。 */
export function manifestNotes(plugin: Plugin, client: PackageClient, adapted?: FileTree): string[] {
  const { native } = TARGETS[client];
  if (!native) return client === 'codex' && !adapted ? codexNotes(plugin) : [];

  const { manifest } = plugin;
  const generated = nativeManifest(plugin, client) as Partial<PluginManifest>;
  // 作者可以在扩展目录里补上合格的写法，以最后交付的清单为准。
  const delivered = (readObject(adapted?.get(native.manifest)) ?? generated) as Partial<PluginManifest>;
  const omitted: [field: string, reason: string, written: unknown, kept: unknown][] = [
    ['author', '缺少 name', manifest.author, delivered.author],
    // 整个 author 都略去时，问题不在邮箱。
    ['author.email', '不是邮箱地址', generated.author && manifest.author?.email, delivered.author?.email],
    ['homepage', '不是完整的网址', manifest.homepage, delivered.homepage],
    ['repository', '不是完整的网址', manifest.repository, delivered.repository],
  ];
  return [
    ...(generated.name === manifest.name ? [] : [`插件名里不能有 "."，在这里叫 ${generated.name}`]),
    ...omitted.flatMap(([field, reason, written, kept]) =>
      written !== undefined && kept === undefined ? `略去了 plugin.json 的 ${field}，它${reason}` : [],
    ),
  ];
}

/**
 * 这些启动器从注册表取包，不依赖插件目录，可以直接交给客户端启动，使用者也就不需要 Node。
 * 出现占位符或相对路径时仍然走运行时。
 */
function startsAnywhere(server: StdioServer): boolean {
  return (
    ['uvx', 'pipx', 'bunx', 'docker', 'podman'].includes(server.command) && !usesPluginDirectory(server)
  );
}

/** 启动方式里引用了插件目录、数据目录或相对路径。 */
export function usesPluginDirectory({ command, args = [], env = {}, cwd }: StdioServer): boolean {
  return (
    command.startsWith('./') ||
    cwd !== undefined ||
    [...args, ...Object.values(env)].some((value) => /\$\{|(^|[\s=:,])\.{1,2}(\/|$)/.test(value))
  );
}

function directServer(server: McpServer, native: NonNullable<Target['native']>): Json {
  return server.type === 'stdio'
    ? {
        command: server.command,
        args: server.args,
        env: { ...server.env, PLUGIN_ROOT: native.root, PLUGIN_DATA: native.data },
      }
    : { ...native.remote(server.type), url: server.url, headers: server.headers };
}

function bridgedServer(name: string, native: NonNullable<Target['native']>): Json {
  return {
    command: 'node',
    args: [`${native.root}/${RUNTIME_PATH}`, 'mcp', name],
    env: native.dataEnv && { [native.dataEnv]: native.data },
  };
}

function nativeHooks(hooks: Hooks, layout: NonNullable<Target['hooks']>): Json {
  const events: Record<string, unknown[]> = {};
  for (const event of HOOK_EVENTS) {
    const handlers = (hooks[event] ?? []).map((handler, index) => {
      const { timeout = DEFAULT_TIMEOUT[event], statusMessage } = hookHints(handler);
      return {
        ...layout.handler(['hook', event, String(index)]),
        timeout,
        ...(layout.statusMessage && statusMessage ? { statusMessage } : {}),
      };
    });
    if (handlers.length === 0) continue;
    for (const native of layout.events[event]) events[native] = handlers;
  }
  return layout.document(events);
}

/** 标准清单里写给 Codex 的内容；没有时与 Codex 一样，改用它自己的清单里的这两项。 */
export function codexExtension({ manifest, files }: Pick<Plugin, 'manifest' | 'files'>): Json {
  const own = manifest.extensions?.['com.openai'];
  if (own) return own;
  const { interface: display, apps } = readObject(files.get(CODEX_MANIFEST)) ?? {};
  return { interface: display, apps };
}

/**
 * Codex 的展示信息。它一旦看到 interface 就不再从标准字段推导，所以要写全；作者写给 Codex
 * 的值优先。
 */
export function codexInterface({ manifest, files }: Pick<Plugin, 'manifest' | 'files'>): Json {
  const own = Object.entries((codexExtension({ manifest, files }).interface ?? {}) as Json);
  const icon = iconOf(files);
  return merge(
    {
      displayName: manifest.displayName ?? manifest.name,
      shortDescription: manifest.description,
      longDescription: manifest.description,
      developerName: manifest.author?.name,
      websiteURL: manifest.homepage,
      privacyPolicyURL: manifest.privacyPolicyUrl,
      termsOfServiceURL: manifest.termsOfServiceUrl,
      ...(icon ? { composerIcon: `./${icon}`, logo: `./${icon}` } : {}),
    },
    // …Url 和 …URL 两种写法 Codex 都认，但同时出现会被当成重复字段，整个插件加载失败。
    Object.fromEntries(own.map(([key, value]) => [key.replace(/Url$/, 'URL'), value])),
  );
}

/** 适配包里的 interface 已经写全；直接引用源包时，作者写了 interface 就要自己写全。 */
function codexNotes(plugin: Plugin): string[] {
  const { interface: display } = codexExtension(plugin) as { interface?: { shortDescription?: string } };
  return display && !display.shortDescription
    ? [
        '写了 extensions["com.openai"].interface 就不再展示标准字段，其中缺少 shortDescription，' +
          '插件列表里不会有描述',
      ]
    : [];
}

/**
 * Codex 只认 1.0.0，遇到更新的版本会拒绝整个包：降低声明的版本，把 1.1.0 的内容放进它自己的
 * 命名空间。扩展目录已经叠加过，作者写在 codex/ 里的清单也按同样的规则处理。
 */
function lowerToCodex(files: FileTree, bridged: Json | undefined, source: FileTree): void {
  const manifest = (readObject(files.get('plugin.json')) ?? {}) as unknown as PluginManifest;
  const own = codexExtension({ manifest, files });
  const hooks = codexHooks([bridged, own.hooks, files.has(HOOKS_FILE) && HOOKS_FILE], (path) =>
    readObject(files.get(path) ?? source.get(path)),
  );
  const openai = { ...own, interface: codexInterface({ manifest, files }), hooks };
  files.set(
    'plugin.json',
    jsonFile({
      ...manifest,
      $schema: schemaId('plugin', '1.0.0'),
      extensions: { ...manifest.extensions, 'com.openai': openai },
      // 1.0.0 没有这三个字段，内容已经写进 interface。
      displayName: undefined,
      privacyPolicyUrl: undefined,
      termsOfServiceUrl: undefined,
    }),
  );
  const mcp = readObject(files.get('mcp.json'));
  if (mcp) {
    const servers = Object.entries((mcp.mcpServers ?? {}) as Record<string, Json>);
    const mcpServers = Object.fromEntries(
      servers.map(([name, server]) => [name, { ...server, extensions: undefined }]),
    );
    files.set('mcp.json', jsonFile({ $schema: schemaId('mcp', '1.0.0'), mcpServers }));
  }
  files.delete('hooks.json');
  files.delete(HOOKS_FILE);
}

/**
 * 把各处的 hooks 合成一份内联对象。com.openai.hooks 可以是文件路径、对象，或它们的数组；
 * 标准包里的 hooks/hooks.json 要写进清单 Codex 才会加载，被引用时只算一次。
 */
function codexHooks(
  sources: readonly unknown[],
  read: (path: string) => Json | undefined,
): Json | undefined {
  const items = sources.flat().map((item) => (typeof item === 'string' ? posix.normalize(item) : item));
  const documents = [...new Set(items)].filter(Boolean).map((item) => {
    const document = typeof item === 'string' ? read(item) : (item as Json);
    if (!document) {
      throw new CommandError(`com.openai 的 hooks 引用了 ${String(item)}，它不存在或不是合法的 JSON`);
    }
    return document;
  });
  return documents.length > 0 ? documents.reduce((below, above) => merge(below, above)) : undefined;
}

function runtimeConfig(
  { manifest }: Plugin,
  client: PackageClient,
  marketplace: string,
  { hooks, mcpServers }: { hooks?: Hooks; mcpServers?: Record<string, StdioServer> },
): Json {
  return {
    client,
    marketplace,
    plugin: manifest.name,
    hooks:
      hooks &&
      Object.fromEntries(
        Object.entries(hooks).map(([event, handlers]) => [
          event,
          handlers.map(({ command, args }) => ({ command, args })),
        ]),
      ),
    mcpServers,
  };
}
