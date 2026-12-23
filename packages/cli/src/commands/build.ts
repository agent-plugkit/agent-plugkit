/** build：生成各客户端的适配包和市场索引；--check 只检查提交的内容是否过期。 */

import chalk from 'chalk';
import {
  compose,
  needsGenerated,
  ownedPlaces,
  ownsGenerated,
  type PluginReport,
} from '../application/build.js';
import { loadMarketplace, requireMarketplace } from '../application/load-marketplace.js';
import { clientName } from '../application/validate.js';
import { CommandError } from '../core/errors.js';
import {
  applyChanges,
  compareTree,
  ignoredFiles,
  unmarkedExecutables,
  type FileTree,
  type TreeChange,
} from '../infrastructure/file-tree.js';
import { oneLine } from '../utils/text.js';
import { pluginLabel, printIssues, requireNoErrors } from './report.js';

export function runBuild({ check = false, root }: { check?: boolean; root: string }): void {
  const directory = requireMarketplace(root);
  const { tree, reports } = compose(directory, loadMarketplace(directory));
  for (const report of reports.filter(({ issues }) => issues.length > 0)) {
    console.log(pluginLabel(report));
    printIssues(report);
  }
  requireNoErrors(reports, check ? '' : '，没有写入任何文件');

  const changes = findChanges(directory, tree, check);
  if (check) {
    if (changes.length > 0) {
      printChanges(changes);
      throw new CommandError('生成的文件已过期，请运行 agent-plugkit build 并提交结果');
    }
    const [first] = unmarkedExecutables(directory, tree);
    if (first) {
      throw new CommandError(`${oneLine(first)} 等文件没有记录可执行权限，运行 agent-plugkit build 查看处理办法`);
    }
    console.log(chalk.green('✓ 生成的文件是最新的'));
    return;
  }

  applyChanges(directory, tree, changes);
  printChanges(changes);
  printCopies(reports);
  printIgnored(directory, tree);
  printUnmarked(directory, tree);
  console.log(chalk.green(changes.length > 0 ? '✓ 构建完成' : '✓ 构建完成，没有变化'));
}

function findChanges(directory: string, tree: FileTree, check: boolean): TreeChange[] {
  const ours = ownsGenerated(directory);
  const places = ownedPlaces({ generated: ours || needsGenerated(tree) });
  const changes = compareTree(directory, tree, places, { ignoreLineEndings: check });
  const foreign = changes.filter(({ kind, path }) => kind === 'removed' && path.startsWith('generated/'));
  if (!ours && foreign[0]) {
    throw new CommandError(
      `适配包要写进 generated/，但里面已有 ${foreign.length} 个别的文件，例如 ${oneLine(foreign[0].path)}；` +
        '这个目录会被 agent-plugkit 整个接管，请先把它们移走',
    );
  }
  return changes;
}

const KINDS = { added: '新增', changed: '更新', removed: '删除' } as const;

/** 适配包按目录汇总，只有索引逐个列出，免得一次列出上百个文件。 */
function printChanges(changes: readonly TreeChange[]): void {
  const lines = new Map<string, number>();
  for (const { path, kind } of changes) {
    const [top, client, name, ...rest] = path.split('/');
    const place = top === 'generated' && rest.length > 0 ? `${top}/${client}/${name}/` : path;
    const line = `  ${KINDS[kind]} ${oneLine(place)}`;
    lines.set(line, (lines.get(line) ?? 0) + 1);
  }
  for (const [line, count] of lines) {
    console.log(line.endsWith('/') ? `${line}（${count} 个文件）` : line);
  }
}

/** 外部插件的副本会随本仓库一起公开，明确列出来。 */
function printCopies(reports: readonly PluginReport[]): void {
  for (const { git, delivery, plugin } of reports) {
    const clients = [...delivery].filter(([, kind]) => kind !== 'source').map(([client]) => client);
    if (!git || !plugin || clients.length === 0) continue;
    console.log(
      chalk.yellow(
        `  ⚠ ${plugin.manifest.name} 来自 ${git.url}，为 ${clients.map(clientName).join('、')} ` +
          '复制了一份到 generated/，会随本仓库一起分发',
      ),
    );
  }
}

function printIgnored(directory: string, tree: FileTree): void {
  const [first, ...rest] = ignoredFiles(directory, tree.keys());
  if (!first) return;
  console.log(
    chalk.yellow(
      `  ⚠ ${oneLine(first)}${rest.length > 0 ? ` 等 ${rest.length + 1} 个文件` : ''}被 .gitignore 忽略，` +
        '提交后插件会缺文件；在 .gitignore 末尾加上 !/generated/** 或对应的例外',
    ),
  );
}

/** 直接写，或加上双引号之后，bash、PowerShell 和 cmd 都不会改动的文件名。 */
const PLAIN = /^[\p{L}\p{M}\p{N}_./+-]+$/u;
const QUOTABLE = /^[\p{L}\p{M}\p{N}_./+ @=,-]+$/u;

function printUnmarked(directory: string, tree: FileTree): void {
  const paths = unmarkedExecutables(directory, tree);
  const names = paths.filter((path) => QUOTABLE.test(path));
  if (names.length > 0) {
    console.log(
      chalk.yellow('  ⚠ 这里的 Git 不会自动记录可执行权限，提交前请运行下面的命令，否则脚本在 macOS 和 Linux 上启动不了：'),
    );
    const quoted = names.map((path) => (PLAIN.test(path) ? path : `"${path}"`));
    console.log(`    git add --chmod=+x -- ${quoted.join(' ')}`);
  }
  // 文件名来自插件，其中的特殊字符会被 shell 当成命令执行，不能拼进让人复制的命令。
  for (const path of paths.filter((path) => !QUOTABLE.test(path))) {
    console.log(
      chalk.yellow(`  ⚠ 文件名里有特殊字符，请自己转义后用 git add --chmod=+x 标记：${oneLine(path)}`),
    );
  }
}
