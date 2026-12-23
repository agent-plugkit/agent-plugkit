/**
 * 内存中的文件树：适配器只产出文件树，比对和写盘都集中在这里。
 * 键是相对根目录、以 `/` 分隔的路径。
 */

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, sep } from 'node:path';
import { CommandError } from '../core/errors.js';
import { oneLine } from '../utils/text.js';
import { authorizeExistingDirectory, resolveAuthorizedPath } from './authorized-path.js';
import { parseStaged, runGit, splitPaths, tracksFileMode } from './git.js';

export interface FileEntry {
  readonly bytes: Buffer;
  readonly executable: boolean;
}

export type FileTree = Map<string, FileEntry>;

export function textFile(content: string): FileEntry {
  return { bytes: Buffer.from(content), executable: false };
}

export function jsonFile(value: unknown): FileEntry {
  return textFile(`${JSON.stringify(value, null, 2)}\n`);
}

/** 取出某个目录下的文件，路径改为相对该目录。 */
export function subtree(tree: FileTree, directory: string): FileTree {
  const prefix = `${directory}/`;
  return new Map(
    [...tree]
      .filter(([path]) => path.startsWith(prefix))
      .map(([path, entry]) => [path.slice(prefix.length), entry]),
  );
}

/** 列出目录下的全部文件，路径相对 directory。 */
export function listDirectory(directory: string, parent = ''): string[] {
  return readdirSync(join(directory, parent), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '.git') return [];
    const path = posix.join(parent, entry.name);
    return entry.isDirectory() ? listDirectory(directory, path) : [path];
  });
}

/** 找出被 .gitignore 挡住的文件。已经提交过的不算，不是 Git 仓库时返回空。 */
export function ignoredFiles(rootDir: string, paths: Iterable<string>): string[] {
  const { status, stdout } = runGit(['-C', rootDir, 'check-ignore', '-z', '--stdin'], {
    input: [...paths].join('\0'),
  });
  return status === 0 ? splitPaths(stdout) : [];
}

/**
 * Git 不看磁盘权限时（例如 Windows），新文件一律记成不可执行，要由作者明确标记。
 * 返回应当可执行、但索引里还没有这样记录的文件。
 */
export function unmarkedExecutables(rootDir: string, tree: FileTree): string[] {
  const paths = [...tree].filter(([, { executable }]) => executable).map(([path]) => path);
  if (paths.length === 0 || tracksFileMode(rootDir)) return [];
  const { status, stdout } = runGit(['-C', rootDir, 'ls-files', '--stage', '-z']);
  if (status !== 0) return []; // 不是 Git 仓库
  const marked = new Set(
    parseStaged(stdout)
      .filter(({ mode }) => mode === '100755')
      .map(({ path }) => path),
  );
  return paths.filter((path) => !marked.has(path));
}

export interface TreeChange {
  readonly path: string;
  readonly kind: 'added' | 'changed' | 'removed';
}

/**
 * 比较磁盘与期望的文件树。owned 是完全归工具所有的文件或目录，多出来的部分算作待删除，
 * 被 .gitignore 忽略的除外：它们不会提交，删了也无法从 Git 找回。
 * 路径上有符号链接时报错，否则之后会写到仓库外面。
 *
 * ignoreLineEndings 用于检查已提交的内容：Git 在提交和检出时可能转换换行，只差换行不算过期。
 * 写盘前的比较不能这样放宽，否则脚本里多余的 CR 永远改不掉。
 */
export function compareTree(
  rootDir: string,
  tree: FileTree,
  owned: readonly string[],
  { ignoreLineEndings = false } = {},
): TreeChange[] {
  const root = authorizeExistingDirectory(rootDir);
  const compareMode = tracksFileMode(rootDir);
  // 以目录里列出的文件名为准：大小写不敏感的文件系统上，只改了大小写的文件按路径也能打开。
  const present = new Set(
    owned.flatMap((place) => {
      const stat = lstatSync(join(rootDir, place), { throwIfNoEntry: false });
      return stat?.isDirectory() ? listDirectory(rootDir, place) : stat ? [place] : [];
    }),
  );

  const changes: TreeChange[] = [];
  for (const [path, entry] of tree) {
    const file = ownFile(root, path);
    if (!present.has(path)) changes.push({ path, kind: 'added' });
    else if (
      !sameContent(readFileSync(file), entry.bytes, ignoreLineEndings) ||
      (compareMode && ((statSync(file).mode & 0o111) !== 0) !== entry.executable)
    ) {
      changes.push({ path, kind: 'changed' });
    }
  }
  const extra = [...present].filter((path) => !tree.has(path));
  const ignored = new Set(ignoredFiles(rootDir, extra));
  for (const path of extra) if (!ignored.has(path)) changes.push({ path, kind: 'removed' });
  return changes.sort((a, b) => (a.path < b.path ? -1 : 1));
}

function ownFile(root: ReturnType<typeof authorizeExistingDirectory>, path: string): string {
  try {
    return resolveAuthorizedPath(root, path);
  } catch (error) {
    throw new CommandError(oneLine(`不能使用 ${path}：${(error as Error).message}`));
  }
}

function sameContent(actual: Buffer, expected: Buffer, ignoreLineEndings: boolean): boolean {
  if (actual.equals(expected)) return true;
  const unix = (bytes: Buffer): string => bytes.toString('latin1').replaceAll('\r\n', '\n');
  return ignoreLineEndings && unix(actual) === unix(expected);
}

/** 按 compareTree 的结果写盘，并清掉因此变空的目录。 */
export function applyChanges(
  rootDir: string,
  tree: FileTree,
  changes: readonly TreeChange[],
): void {
  for (const { path, kind } of changes) {
    const file = join(rootDir, path);
    if (kind !== 'removed') continue;
    rmSync(file, { force: true });
    let parent = dirname(file);
    while (parent.startsWith(`${rootDir}${sep}`) && readdirSync(parent).length === 0) {
      rmSync(parent, { recursive: true });
      parent = dirname(parent);
    }
  }
  for (const { path, kind } of changes) {
    const entry = tree.get(path);
    if (kind === 'removed' || !entry) continue;
    const file = join(rootDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, entry.bytes);
    chmodSync(file, entry.executable ? 0o755 : 0o644);
  }
}
