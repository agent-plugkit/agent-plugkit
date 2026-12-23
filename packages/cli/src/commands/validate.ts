/** validate：检查市场或单个插件，并说明每个客户端会拿到什么、缺什么。 */

import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { compose, type Delivery, type PluginReport } from '../application/build.js';
import {
  MARKETPLACE_FILE,
  loadMarketplace,
  requireMarketplace,
} from '../application/load-marketplace.js';
import { clientName, clientNotes } from '../application/validate.js';
import { CommandError } from '../core/errors.js';
import type { FileTree } from '../infrastructure/file-tree.js';
import { pluginLabel, printIssues, requireNoErrors } from './report.js';

const DELIVERIES: Readonly<Record<Delivery, string>> = {
  source: '直接使用源包',
  adapted: '使用适配包',
  copied: '使用源包的副本',
};

export function runValidate(path: string | undefined, { root }: { root: string }): void {
  const { tree, reports } = composeAt(path ?? root, path !== undefined);

  for (const report of reports) printReport(report, tree);
  requireNoErrors(reports, '');
  console.log(chalk.green(`✓ ${reports.length} 个插件验证通过`));
}

/** 目录可以是市场，也可以是单个插件；没有明确指定时向上查找市场。 */
function composeAt(directory: string, explicit: boolean): ReturnType<typeof compose> {
  const isMarketplace = existsSync(join(directory, MARKETPLACE_FILE));
  if (!isMarketplace && existsSync(join(directory, 'plugin.json'))) {
    return compose(realpathSync.native(directory), { name: 'local', plugins: [{ source: '.' }] });
  }
  if (explicit && !isMarketplace) {
    throw new CommandError(`${directory} 里没有 plugin.json，也没有 ${MARKETPLACE_FILE}`);
  }
  const marketplace = requireMarketplace(directory);
  return compose(marketplace, loadMarketplace(marketplace));
}

function printReport(report: PluginReport, tree: FileTree): void {
  const valid = report.issues.every(({ level }) => level !== 'error');
  console.log(valid ? chalk.green(`✓ ${pluginLabel(report)}`) : chalk.red(`✗ ${pluginLabel(report)}`));
  printIssues(report);
  for (const [kind, label] of Object.entries(DELIVERIES)) {
    const clients = [...report.delivery].filter(([, value]) => value === kind);
    if (clients.length > 0) {
      console.log(`  ${label}：${clients.map(([client]) => clientName(client)).join('、')}`);
    }
  }
  for (const [note, clients] of clientNotes(report, tree)) {
    console.log(`  ${clients.map(clientName).join('、')}：${note}`);
  }
}
