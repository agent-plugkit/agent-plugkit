/** 几个命令共用的终端输出：按插件列出问题。 */

import chalk from 'chalk';
import type { PluginReport } from '../application/build.js';
import { CommandError } from '../core/errors.js';
import { oneLine } from '../utils/text.js';

export function pluginLabel({ plugin, entry }: PluginReport): string {
  if (!plugin) return entry.path ? `${entry.source} 的 ${entry.path}` : entry.source;
  const { name, version } = plugin.manifest;
  return oneLine(version ? `${name} ${version}` : name);
}

export function printIssues({ issues }: PluginReport): void {
  for (const { level, message } of issues) {
    const text = oneLine(message);
    console.log(level === 'error' ? chalk.red(`  ✗ ${text}`) : chalk.yellow(`  ⚠ ${text}`));
  }
}

/** 有错误时中止命令。 */
export function requireNoErrors(reports: readonly PluginReport[], consequence: string): void {
  const count = reports.flatMap(({ issues }) => issues).filter(({ level }) => level === 'error').length;
  if (count > 0) throw new CommandError(`有 ${count} 个错误${consequence}`);
}
