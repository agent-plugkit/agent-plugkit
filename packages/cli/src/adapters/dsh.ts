/**
 * DSH 适配。DSH 不读标准清单：安装单位是带 cordis.patch.yml 的 npm 形态 bundle，市场索引是
 * 另一种 `format: 1` 的 JSON。这里只依赖它公开的约定，不引用它的包。
 */

import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import semver from 'semver';
import { stringify } from 'yaml';
import type { Plugin } from '../application/load-plugin.js';
import { resource } from '../core/resources.js';
import { jsonFile, textFile, type FileTree } from '../infrastructure/file-tree.js';
import type { McpServer } from '../schema/agent-plugins.js';
import type { DshConfig } from '../schema/dsh.js';
import type { MarketplaceConfig, MarketplaceEntry } from '../schema/marketplace.js';
import { merge } from './overlay.js';
import { iconOf, sharedFiles, usesPluginDirectory } from './packages.js';

type Json = Record<string, unknown>;

/** 带 dsh.json 的插件。 */
export type DshPlugin = Plugin & { readonly dsh: DshConfig };

export const DSH_INDEX = 'dsh-market.json';

const PATCH = 'cordis.patch.yml';
const PROVIDER = readFileSync(resource('runtime/dsh-skill-provider.js'));

/** 索引里的内联图标上限。 */
const MAX_ICON_BYTES = 32 * 1024;

export function hasDsh(plugin: Plugin): plugin is DshPlugin {
  return plugin.dsh !== undefined;
}

export function dshPackageName({ manifest, dsh }: DshPlugin): string {
  return dsh.package ?? manifest.name;
}

/** 生成 bundle。problems 是 DSH 做不到的部分，非空时结果不可用。 */
export function buildDshBundle(plugin: DshPlugin): {
  readonly files: FileTree;
  readonly problems: readonly string[];
} {
  const { manifest, dsh, skills, servers } = plugin;
  const problems: string[] = [];
  const packageName = dshPackageName(plugin);
  const files = sharedFiles(plugin);
  const rows: Json[] = [];

  if (semver.valid(manifest.version) !== manifest.version || !manifest.version) {
    problems.push('plugin.json 的 version 须为完整的 SemVer 版本，例如 1.2.0');
  }
  const icon = dsh.icon ?? iconOf(plugin.files);
  if (icon && isFile(icon) && !files.has(posix.normalize(icon))) {
    problems.push(`dsh.json 的 icon 指向的文件不存在：${icon}`);
  }

  if (skills.length > 0) {
    files.set('lib/skill-provider.js', { bytes: PROVIDER, executable: false });
    files.set(
      'lib/skill-manifest.json',
      jsonFile({
        provider: `agent-plugkit-${rowId(packageName)}`,
        skills: skills.map(({ name, description, frontmatter }) => ({
          name,
          description,
          invocation: {
            modelInvocable: !flag(frontmatter['disable-model-invocation'], false),
            userInvocable: flag(frontmatter['user-invocable'], true),
          },
        })),
      }),
    );
    rows.push({
      id: `apk-${rowId(manifest.name)}-skills-provider`,
      name: `${packageName}/skill-provider`,
    });
  }
  for (const [name, server] of Object.entries(servers)) {
    const problem = serverProblem(name, server);
    if (problem) problems.push(`mcp.json 的 ${name}: ${problem}`);
    rows.push({
      id: `apk-${rowId(manifest.name)}-mcp-${name}`,
      name: '@deepseek-ai/dsh-mcp-client',
      config: serverConfig(name, server),
    });
  }
  if (rows.length === 0) problems.push('DSH 只能使用 Skills 和 MCP，这个插件两样都没有');
  files.set(PATCH, textFile(stringify([{ insert: rows }], { lineWidth: 0, blockQuote: false })));

  const { version, description, author, homepage, repository, license, keywords } = manifest;
  files.set(
    'package.json',
    jsonFile({
      name: packageName,
      version,
      description,
      type: 'module',
      author,
      homepage,
      repository,
      license,
      keywords,
      icon: icon && isFile(icon) ? `./${posix.normalize(icon)}` : icon,
      engines: { dsh: dsh.engines.dsh },
      dsh: { manifestVersion: 1, bundle: { patch: `./${PATCH}` } },
      ...(skills.length > 0
        ? {
            main: 'lib/skill-provider.js',
            exports: {
              '.': './lib/skill-provider.js',
              './skill-provider': './lib/skill-provider.js',
              [`./${PATCH}`]: `./${PATCH}`,
              './package.json': './package.json',
            },
          }
        : {}),
      files: [...new Set([...files.keys()].map((path) => path.split('/')[0]!))]
        .filter((name) => name !== 'package.json')
        .sort(),
    }),
  );
  return { files, problems };
}

/** bundle 和市场索引里没有的东西。 */
export function dshNotes({ manifest, dsh, hooks, files }: DshPlugin): string[] {
  const notes: string[] = [];
  if (Object.keys(hooks).length > 0) notes.push('不支持 hooks');
  if (files.has('package.json')) {
    notes.push('源包的 package.json 会换成生成的那份，其中的 dependencies 不会安装');
  }
  if (!dsh.release) return notes;
  const icon = dsh.icon ?? iconOf(files);
  if (icon && isFile(icon) && !inlineIcon(icon, files)) {
    notes.push('市场里不显示图标：须为 SVG、PNG、JPEG 或 WebP，且不超过 32 KiB');
  }
  const { homepage, repository } = manifest;
  if (homepage && !webPage(homepage)) notes.push('市场里不显示 homepage：它不是完整的网址');
  if (repository && !webRepository(repository)) {
    notes.push('市场里不显示 repository：它不是能在浏览器里打开的地址');
  }
  return notes;
}

/** 索引只列出声明了 release 的插件；一个都没有时不生成索引。 */
export function buildDshIndex(
  marketplace: MarketplaceConfig,
  plugins: readonly { readonly plugin: DshPlugin; readonly entry: MarketplaceEntry }[],
): Json | undefined {
  const published = plugins.filter(({ plugin }) => plugin.dsh.release);
  if (published.length === 0) return undefined;
  const categories: Json = {};
  const labels: Json = {};
  const entries = published.map(({ plugin, entry }) => {
    const { manifest, dsh, files, skills, servers } = plugin;
    const own = [
      ...(dsh.labels ?? []),
      ...(skills.length > 0 ? ['skill'] : []),
      ...(Object.keys(servers).length > 0 ? ['mcp'] : []),
    ];
    if (entry.category) categories[entry.category] = { title: { en: entry.category } };
    for (const label of own) {
      labels[label] = { title: { en: { skill: 'Skill', mcp: 'MCP' }[label] ?? label } };
    }
    const { source, publishTimestamp } = dsh.release!;
    const icon = dsh.icon ?? iconOf(files);
    const url = webRepository(manifest.repository);
    const directory = entry.path ?? posix.normalize(entry.source).replace(/\/$/, '');
    const published: Json = {
      name: dshPackageName(plugin),
      title: dsh.title ?? { en: manifest.displayName ?? manifest.name },
      description: dsh.description ?? (manifest.description && { en: manifest.description }),
      icon: icon && isFile(icon) ? inlineIcon(icon, files) : icon,
      author: manifest.author?.name,
      homepage: webPage(manifest.homepage),
      repository: url && {
        url,
        directory: /^[\w.@+-]+(\/[\w.@+-]+)*$/.test(directory) && directory !== '.' ? directory : undefined,
      },
      metadata: {
        category: entry.category,
        labels: [...new Set(own)],
        keywords: manifest.keywords ?? [],
      },
      versions: [
        {
          version: manifest.version,
          publishTimestamp,
          source:
            source.type === 'git' ? { path: `generated/dsh/${manifest.name}`, ...source } : source,
          engines: { dsh: dsh.engines.dsh },
        },
      ],
    };
    return merge(published, entry.index?.dsh ?? {});
  });
  const { name, displayName, description } = marketplace;
  return {
    format: 1,
    title: { en: displayName ?? name },
    description: description && { en: description },
    metadata: { categories, labels },
    plugins: entries,
  };
}

function serverProblem(name: string, server: McpServer): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return '名字在 DSH 里只能用最长 32 个字母、数字、_ 和 -';
  if (server.type === 'sse') return 'DSH 不支持 sse，只支持 stdio 和 streamable-http';
  if (server.type === 'stdio' && usesPluginDirectory(server)) {
    return 'DSH 启动 MCP 时不知道插件装在哪里，不能引用插件目录、数据目录或相对路径';
  }
  return undefined;
}

function serverConfig(serverName: string, server: McpServer): Json {
  return server.type === 'stdio'
    ? { serverName, transport: 'stdio', command: server.command, args: server.args, env: server.env }
    : { serverName, transport: 'streamable-http', url: server.url, headers: server.headers };
}

function rowId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

/** YAML 1.2 把 yes、on 读成字符串，DSH 把它们当布尔值。 */
function flag(value: unknown, fallback: boolean): boolean {
  const text = String(value).toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(text)) return true;
  if (['false', 'no', 'off', '0'].includes(text)) return false;
  return fallback;
}

function isFile(icon: string): boolean {
  return !/^(data:|https:)/.test(icon);
}

/** 索引可能从 Git 地址读取，那时相对路径的图标会让整个索引被拒，所以内联。放不下就不写图标。 */
function inlineIcon(path: string, files: FileTree): string | undefined {
  const type = { '.svg': 'svg+xml', '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp' }[
    posix.extname(path).toLowerCase()
  ];
  const bytes = files.get(posix.normalize(path))?.bytes;
  if (!type || !bytes || bytes.length > MAX_ICON_BYTES) return undefined;
  return `data:image/${type};base64,${bytes.toString('base64')}`;
}

function webPage(homepage = ''): string | undefined {
  return /^https?:\/\/\S+$/.test(homepage) ? homepage : undefined;
}

/** repository 的写法不一，统一成能在浏览器里打开的地址。 */
export function webRepository(repository = ''): string | undefined {
  const url = repository
    .trim()
    .replace(/^git\+/, '')
    .replace(/^(github:)?([\w.-]+\/[\w.-]+)$/, 'https://github.com/$2')
    .replace(/^(ssh:\/\/)?[\w.-]+@([\w.-]+)(:\d+)?[:/]/, 'https://$2/')
    .replace(/\/$/, '')
    .replace(/\.git$/, '');
  return /^https?:\/\/[^/@?#\s]+\/[^?#\s]+$/.test(url) ? url : undefined;
}
