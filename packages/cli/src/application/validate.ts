/** 说明每个客户端与标准行为的差别，写给插件作者看。 */

import { dshNotes, hasDsh } from '../adapters/dsh.js';
import { manifestNotes } from '../adapters/packages.js';
import { RUNTIME_PATH, TARGETS, ownManifest } from '../adapters/targets.js';
import { subtree, type FileTree } from '../infrastructure/file-tree.js';
import { HOOK_EVENTS } from '../schema/agent-plugins.js';
import type { ClientId } from '../schema/marketplace.js';
import type { PluginReport } from './build.js';

export function clientName(client: ClientId): string {
  return client === 'dsh' ? 'DSH' : TARGETS[client].name;
}

/** 返回「说明 → 适用的客户端」，同样的说明合并成一条。 */
export function clientNotes(report: PluginReport, tree: FileTree): Map<string, ClientId[]> {
  const notes = new Map<string, ClientId[]>();
  for (const client of report.delivery.keys()) {
    for (const note of notesFor(report, client, tree)) {
      notes.set(note, [...(notes.get(note) ?? []), client]);
    }
  }
  return notes;
}

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'bun.lock'];

function notesFor({ plugin, entry, delivery }: PluginReport, client: ClientId, tree: FileTree): string[] {
  if (!plugin) return [];
  if (client === 'dsh') return hasDsh(plugin) ? dshNotes(plugin) : [];

  const { files, manifest, specVersion } = plugin;
  const { versions, limits = {} } = TARGETS[client];
  const notes: (string | undefined)[] = [];
  // 自带原生清单时，客户端只看作者为它写的内容，与标准的差别不适用。
  if (!ownManifest(files, client)) {
    const used = HOOK_EVENTS.filter((event) => plugin.hooks[event]);
    if (used.length > 0) notes.push(limits.hooks);
    else if (!versions.includes(specVersion)) notes.push(limits.version);
    notes.push(...used.map((event) => limits[event] && `${event} ${limits[event]}`));

    const adapted =
      delivery.get(client) === 'adapted' ? subtree(tree, `generated/${client}/${manifest.name}`) : undefined;
    if (adapted?.has(RUNTIME_PATH)) {
      notes.push('使用者需要 Node.js 18 或更新版本，没有时标准 hooks 不生效也不拦截，本地 MCP 启动不了');
    }
    notes.push(...manifestNotes(plugin, client, adapted));
  }
  if (entry.source === '.' && files.has('package.json') && LOCKFILES.some((file) => files.has(file))) {
    notes.push(limits.dependencies);
  }
  return notes.filter((note) => note !== undefined);
}
