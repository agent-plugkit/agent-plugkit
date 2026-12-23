/** 找到并核对本地市场里的 DSH bundle。它在 DSH 的宿主进程里运行，与源插件不一致就不能安装。 */

import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { compareTree, listDirectory, type FileTree } from '../infrastructure/file-tree.js';
import { oneLine } from '../utils/text.js';
import { clientsOf, compose } from './build.js';
import { loadMarketplace, requireMarketplace } from './load-marketplace.js';
import type { DshBundle } from './marketplace-registration-contract.js';
import { isLocal } from './resolve-source.js';

const directoryOf = (name: string): string => `generated/dsh/${name}`;

export function findDshBundles(start: string, names: readonly string[]): DshBundle[] {
  const root = requireMarketplace(start);
  const built = names.filter((name) => existsSync(join(root, directoryOf(name), 'package.json')));
  const { expected, unreadable } = composeBundles(root, built);

  const problemOf = (name: string): string | undefined => {
    const directory = directoryOf(name);
    if (!built.includes(name)) {
      return `没有 ${directory}；插件要带 dsh.json，并先运行 agent-plugkit build。`;
    }
    const files = new Map([...expected].filter(([path]) => path.startsWith(`${directory}/`)));
    if (files.size === 0) {
      return unreadable.length > 0
        ? `无法核对 ${directory}，因为读不出这些插件：${unreadable.join('；')}`
        : `没有插件会生成 ${directory}，它可能是以前留下的；请检查插件名、dsh.json 和 clients。`;
    }
    if (compareTree(root, files, [directory], { ignoreLineEndings: true }).length > 0) {
      return `${directory} 已过期；请重新运行 agent-plugkit build。`;
    }
    // build 不能删被 .gitignore 忽略的文件，所以上面的比较不报告它们；但它们会一起装进 DSH。
    const [extra] = listDirectory(root, directory).filter((path) => !files.has(path)).sort();
    return (
      extra &&
      `${directory} 里多出了 ${posix.relative(directory, extra)}；` +
        '它被 .gitignore 忽略，build 不会清理，请移走后重试。'
    );
  };
  return names.map((name) => {
    const problem = problemOf(name);
    return { name, path: join(root, directoryOf(name)), ...(problem && { problem: oneLine(problem) }) };
  });
}

/** 重新组装点名的 bundle。外部插件要按锁定的提交取回，所以排在后面，都找到了就不再联网。 */
function composeBundles(
  root: string,
  names: readonly string[],
): { readonly expected: FileTree; readonly unreadable: readonly string[] } {
  const marketplace = loadMarketplace(root);
  const candidates = marketplace.plugins.filter((entry) => clientsOf(entry).includes('dsh'));
  const entries = [...candidates.filter(isLocal), ...candidates.filter((entry) => !isLocal(entry))];

  const expected: FileTree = new Map();
  const unreadable: string[] = [];
  for (const entry of entries) {
    if (names.every((name) => expected.has(`${directoryOf(name)}/package.json`))) break;
    const { tree, reports } = compose(root, { ...marketplace, plugins: [entry] });
    for (const [path, file] of tree) expected.set(path, file);
    for (const { plugin, issues } of reports) {
      const failure = issues.find(({ level }) => level === 'error');
      if (!plugin && failure) unreadable.push(`${entry.source}（${failure.message}）`);
    }
  }
  return { expected, unreadable };
}
