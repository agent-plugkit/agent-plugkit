/** 各客户端的市场索引。输入插件和它在索引里的来源，输出索引内容。 */

import type { Plugin } from '../application/load-plugin.js';
import type { GitSource } from '../application/resolve-source.js';
import type { FileTree } from '../infrastructure/file-tree.js';
import type { PackageClient } from '../schema/extension.js';
import type { MarketplaceConfig, MarketplaceEntry } from '../schema/marketplace.js';
import { merge, readObject } from './overlay.js';
import { codexInterface, nativeManifest } from './packages.js';
import { ownManifest } from './targets.js';

type Json = Record<string, unknown>;

export interface IndexedPlugin {
  readonly plugin: Plugin;
  readonly entry: MarketplaceEntry;
  /** 仓库内以 `./` 开头的目录，或可以直接安装的 Git 来源。 */
  readonly source: string | GitSource;
  /** 客户端从这个来源拿到的文件：适配包，或源包原样。 */
  readonly files: FileTree;
}

/** 这个客户端的索引能不能指向该 Git 来源；不能时要把插件复制到本仓库。 */
export function supportsGitSource(client: PackageClient, { url, path }: GitSource): boolean {
  if (client === 'grok') return path === undefined; // 远端来源不能指定子目录
  if (client === 'cursor') return URL.canParse(url) && url.endsWith('.git'); // 索引格式的要求
  return true;
}

export function buildIndex(
  client: PackageClient,
  marketplace: MarketplaceConfig,
  plugins: readonly IndexedPlugin[],
): Json {
  const { name, displayName, description } = marketplace;
  const owner = marketplace.owner ?? { name: displayName ?? name };
  const entries = plugins.map((indexed) => {
    const index = client === 'codex' ? codexEntry(indexed) : displayedEntry(client, indexed);
    return merge(index, indexed.entry.index?.[client] ?? {});
  });
  switch (client) {
    case 'codex':
      return { name, interface: { displayName: displayName ?? name }, plugins: entries };
    case 'claude':
    case 'grok':
      return { name, owner, description, plugins: entries };
    default:
      return { name, owner, metadata: description && { description }, plugins: entries };
  }
}

function displayedEntry(client: PackageClient, { plugin, entry, source, files }: IndexedPlugin): Json {
  const { logo: _, ...manifest } = nativeManifest(plugin, client);
  const path = ownManifest(files, client);
  // Claude Code 以插件自己的清单为准；两处的版本不一致时，它的校验器会警告。
  const own = client === 'claude' && path ? readObject(files.get(path)) : undefined;
  return {
    ...manifest,
    version: own?.version ? undefined : manifest.version,
    category: entry.category,
    source: locate(client, source),
  };
}

function codexEntry({ plugin, entry, source }: IndexedPlugin): Json {
  const { name, description, version } = plugin.manifest;
  const { displayName, shortDescription, developerName, category } = codexInterface(plugin);
  return {
    name,
    // 来自 Git 的插件要安装后才读得到自己的清单，在那之前列表里只有这些信息。
    description,
    version,
    interface: { displayName, shortDescription, developerName },
    source: locate('codex', source),
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: entry.category ?? category ?? 'General',
  };
}

function locate(client: PackageClient, source: string | GitSource): unknown {
  if (typeof source === 'string') {
    if (client === 'codex') return { source: 'local', path: source };
    return client === 'grok' ? { type: 'local', path: source } : source;
  }
  const { path, ...repository } = source;
  if (path === undefined) return { source: 'url', ...repository };
  return { source: client === 'copilot' ? 'url' : 'git-subdir', ...source };
}
