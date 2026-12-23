/**
 * 把 marketplace.yaml 描述的插件变成应当提交的文件：各客户端的适配包和市场索引。
 * 这里只在内存里组装，比对和写盘由命令层决定。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  DSH_INDEX,
  buildDshBundle,
  buildDshIndex,
  dshPackageName,
  hasDsh,
  type DshPlugin,
} from '../adapters/dsh.js';
import { buildIndex, supportsGitSource, type IndexedPlugin } from '../adapters/indexes.js';
import { adaptPlugin, unreadFiles } from '../adapters/packages.js';
import { TARGETS } from '../adapters/targets.js';
import { isCommandError } from '../core/errors.js';
import { jsonFile, textFile, type FileTree } from '../infrastructure/file-tree.js';
import type { SourceFiles } from '../infrastructure/source-files.js';
import { NAMESPACE, PACKAGE_CLIENTS } from '../schema/extension.js';
import { CLIENTS, type ClientId, type MarketplaceConfig, type MarketplaceEntry } from '../schema/marketplace.js';
import { MARKETPLACE_FILE } from './load-marketplace.js';
import { loadPlugin, type Issue, type Plugin } from './load-plugin.js';
import { readSource, type GitSource } from './resolve-source.js';

const INDEXES: readonly string[] = [
  ...PACKAGE_CLIENTS.map((client) => TARGETS[client].index),
  DSH_INDEX,
];

/**
 * 说明 generated/ 由谁生成，也让 GitHub 在 diff 里折叠它。别的工具也常用这个目录名，
 * 没有这行说明的 generated/ 是别人的，不能清理。
 */
const MARKER = 'generated/.gitattributes';
const MARKER_TEXT = '# Written by agent-plugkit build. Do not edit files in this directory.\n';

function isMarker(text: string | undefined): boolean {
  return text?.startsWith('# Written by agent-plugkit') ?? false;
}

/** 完全归工具所有的位置：不在结果里的文件会被清掉。generated 为 false 时不含 generated/。 */
export function ownedPlaces({ generated }: { generated: boolean }): readonly string[] {
  return generated ? ['generated', ...INDEXES] : INDEXES;
}

/** 仓库里的 generated/ 是不是本工具生成的。 */
export function ownsGenerated(root: string): boolean {
  const file = join(root, MARKER);
  return existsSync(file) && isMarker(readFileSync(file, 'utf8'));
}

export function needsGenerated(tree: FileTree): boolean {
  return [...tree.keys()].some((path) => path.startsWith('generated/'));
}

/**
 * 客户端拿到什么。source 直接引用源包；adapted 是生成的适配包；copied 内容不变，但索引指不到
 * 那个来源，只能复制一份到本仓库。
 */
export type Delivery = 'source' | 'adapted' | 'copied';

export interface PluginReport {
  readonly entry: MarketplaceEntry;
  /** 来自别的仓库时才有。 */
  readonly git?: GitSource;
  /** 读不出来或有错误时没有。 */
  readonly plugin?: Plugin;
  readonly issues: readonly Issue[];
  readonly delivery: ReadonlyMap<ClientId, Delivery>;
}

interface Draft extends PluginReport {
  readonly issues: Issue[];
  readonly delivery: Map<ClientId, Delivery>;
}

export function compose(
  root: string,
  marketplace: MarketplaceConfig,
): { readonly tree: FileTree; readonly reports: readonly PluginReport[] } {
  const tree: FileTree = new Map();
  const reports = marketplace.plugins.map((entry) => readEntry(root, entry));
  checkNames(reports);

  for (const client of PACKAGE_CLIENTS) {
    const indexed: IndexedPlugin[] = [];
    for (const report of reports) {
      const { plugin, entry, git } = report;
      if (!plugin || !clientsOf(entry).includes(client)) continue;
      const result = attempt(report, () => ({
        adapted: adaptPlugin(plugin, client, marketplace.name),
      }));
      for (const message of unreadFiles(plugin, client)) {
        report.issues.push({ level: 'warning', message });
      }
      if (!result) continue;
      const { adapted } = result;
      const files = adapted ?? plugin.files;
      if (!adapted && (!git || supportsGitSource(client, git))) {
        report.delivery.set(client, 'source');
        indexed.push({ plugin, entry, source: git ?? localSource(entry), files });
        continue;
      }
      const directory = `generated/${client}/${plugin.manifest.name}`;
      place(tree, directory, files);
      report.delivery.set(client, adapted ? 'adapted' : 'copied');
      indexed.push({ plugin, entry, source: `./${directory}`, files });
    }
    if (indexed.length > 0) {
      tree.set(TARGETS[client].index, jsonFile(buildIndex(client, marketplace, indexed)));
    }
  }
  composeDsh(tree, marketplace, reports);

  if (needsGenerated(tree)) tree.set(MARKER, textFile(`${MARKER_TEXT}* linguist-generated\n`));
  return { tree, reports };
}

function composeDsh(tree: FileTree, marketplace: MarketplaceConfig, reports: Draft[]): void {
  const bundles: { plugin: DshPlugin; entry: MarketplaceEntry }[] = [];
  for (const { plugin, entry, issues, delivery } of reports) {
    if (!plugin || !clientsOf(entry).includes('dsh')) continue;
    if (!hasDsh(plugin)) {
      if (entry.clients) issues.push(failure(`clients 里有 dsh，但插件没有 ${NAMESPACE}/dsh.json`));
      continue;
    }
    const { files, problems } = buildDshBundle(plugin);
    issues.push(...problems.map((problem) => failure(`DSH：${problem}`)));
    if (bundles.some((other) => dshPackageName(other.plugin) === dshPackageName(plugin))) {
      issues.push(failure(`DSH 包名 ${dshPackageName(plugin)} 已被另一个插件使用`));
    }
    place(tree, `generated/dsh/${plugin.manifest.name}`, files);
    delivery.set('dsh', 'adapted');
    bundles.push({ plugin, entry });
  }
  const index = buildDshIndex(marketplace, bundles);
  if (index) tree.set(DSH_INDEX, jsonFile(index));
}

function readEntry(root: string, entry: MarketplaceEntry): Draft {
  const draft: Draft = { entry, issues: [], delivery: new Map() };
  const source = attempt(draft, () => readSource(root, entry));
  if (!source) return draft;
  const { content, git } = source;
  const { plugin, issues } = loadPlugin(withoutMarketplaceFiles(content), {
    external: git !== undefined,
  });
  return { ...draft, git, plugin, issues: [...issues] };
}

/** 插件目录同时是市场的根目录时，市场自己的文件不属于插件。 */
function withoutMarketplaceFiles(content: SourceFiles): SourceFiles {
  const { files, links, nested } = content;
  if (!files.has(MARKETPLACE_FILE)) return content;
  const generated = isMarker(files.get(MARKER)?.bytes.toString('utf8'));
  const places = [MARKETPLACE_FILE, ...ownedPlaces({ generated })];
  const belongs = (path: string): boolean =>
    !places.some((place) => path === place || path.startsWith(`${place}/`));
  return {
    files: new Map([...files].filter(([path]) => belongs(path))),
    links: links.filter(({ path }) => belongs(path)),
    nested: nested.filter(belongs),
  };
}

/** 执行会抛出领域错误的步骤，把错误记到插件名下，其余插件照常检查。 */
function attempt<T>(report: Draft, run: () => T): T | undefined {
  try {
    return run();
  } catch (error) {
    if (!isCommandError(error)) throw error;
    report.issues.push(failure(error.message));
    return undefined;
  }
}

function checkNames(reports: readonly Draft[]): void {
  const key = ({ plugin }: Draft): string | undefined => plugin?.manifest.name.replaceAll('.', '-');
  for (const [index, report] of reports.entries()) {
    const twin = reports
      .slice(0, index)
      .find(
        (other) =>
          report.plugin !== undefined &&
          key(other) === key(report) &&
          clientsOf(other.entry).some((client) => clientsOf(report.entry).includes(client)),
      );
    if (twin) {
      report.issues.push(
        failure(`与 ${twin.entry.source} 的插件重名；只差 "." 和 "-" 也算，部分客户端不区分`),
      );
    }
  }
}

export function clientsOf({ clients }: MarketplaceEntry): readonly ClientId[] {
  return clients ?? CLIENTS;
}

function localSource({ source }: MarketplaceEntry): string {
  const path = posix.normalize(source).replace(/\/$/, '');
  return path === '.' ? './' : `./${path}`;
}

/** 副本里不留 .gitignore，否则会有生成文件提交不上去。 */
function place(tree: FileTree, directory: string, files: FileTree): void {
  for (const [path, entry] of files) {
    if (posix.basename(path) !== '.gitignore') tree.set(`${directory}/${path}`, entry);
  }
}

function failure(message: string): Issue {
  return { level: 'error', message };
}
