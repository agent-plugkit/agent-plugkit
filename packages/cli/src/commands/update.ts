/** update：把外部插件锁定到它跟随的分支或标签的最新提交，写回 marketplace.yaml。 */

import { posix } from 'node:path';
import chalk from 'chalk';
import {
  MARKETPLACE_FILE,
  editMarketplace,
  loadMarketplace,
  requireMarketplace,
} from '../application/load-marketplace.js';
import { isLocal, latestCommit } from '../application/resolve-source.js';
import { CommandError } from '../core/errors.js';
import type { MarketplaceEntry } from '../schema/marketplace.js';

export function runUpdate(name: string | undefined, { root }: { root: string }): void {
  const directory = requireMarketplace(root);
  const external = [...loadMarketplace(directory).plugins.entries()].filter(
    ([, entry]) => !isLocal(entry),
  );
  const selected = external.filter(([, entry]) => name === undefined || shortName(entry) === name);
  if (name !== undefined && selected.length === 0) {
    const known = external.map(([, entry]) => shortName(entry)).join('、') || '无';
    throw new CommandError(`没有找到外部插件 ${name}；可以更新的有：${known}`);
  }

  const updates = selected
    .map(([index, entry]) => ({ index, entry, sha: latestCommit(entry) }))
    .filter(({ entry, sha }) => entry.sha !== sha);
  if (updates.length === 0) {
    console.log(chalk.green('✓ 外部插件都已是最新提交'));
    return;
  }
  editMarketplace(directory, (document) => {
    for (const { index, sha } of updates) document.setIn(['plugins', index, 'sha'], sha);
  });
  for (const { entry, sha } of updates) {
    const from = entry.sha ? `${entry.sha.slice(0, 7)} → ` : '';
    console.log(`  ${shortName(entry)}：${from}${sha.slice(0, 7)}`);
  }
  console.log(chalk.green(`✓ 已更新 ${MARKETPLACE_FILE}，请运行 agent-plugkit build 重新生成`));
}

/** 外部插件的简称：插件目录名，没有 path 时是仓库名。 */
function shortName({ source, path }: MarketplaceEntry): string {
  return posix.basename(path ?? source.replace(/\/$/, '')).replace(/\.git$/, '');
}
