/** 把插件的源文件读进内存：本地目录以 Git 的清单为准，外部仓库直接读锁定的提交。 */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import { dirname, join, posix, sep } from 'node:path';
import { CommandError } from '../core/errors.js';
import { listDirectory, subtree, type FileTree } from './file-tree.js';
import { parseStaged, runGit, splitPaths, tracksFileMode } from './git.js';

export interface SourceFiles {
  readonly files: FileTree;
  /** 源目录里的符号链接。resolved 表示目标在目录之内，files 里已经换成目标的内容。 */
  readonly links: readonly { readonly path: string; readonly resolved: boolean }[];
  /** submodule 等嵌套的 Git 仓库，以 / 结尾，内容不会收录。 */
  readonly nested: readonly string[];
}

/** 读取本地目录：不含被忽略的文件，可执行位取 Git 会记录的值，这样在不同机器上构建结果一致。 */
export function readSourceFiles(directory: string): SourceFiles {
  const root = realpathSync.native(directory);
  const files: FileTree = new Map();
  const links = new Map<string, string>();
  const nested: string[] = [];
  const listed: ListedFile[] = listGitFiles(root) ?? listDirectory(root).map((path) => ({ path }));
  for (const { path, executable } of listed) {
    const file = join(root, path);
    const stat = lstat(file);
    if (!stat) continue; // 已从工作区删除，但还没有提交
    if (path.endsWith('/')) nested.push(path);
    else if (stat.isSymbolicLink()) links.set(path, readlinkSync(file).split(sep).join('/'));
    else if (stat.isFile()) {
      files.set(path, {
        bytes: readFileSync(file),
        executable: executable ?? (stat.mode & 0o111) !== 0,
      });
    }
  }
  return withLinks(files, links, nested);
}

/**
 * 读取裸仓库的索引在 directory 下列出的文件，内容直接取自对象库。文件从不检出到磁盘，
 * 所以别人仓库里的配置、过滤器和符号链接都不会在本机起作用。
 */
export function readRepositoryFiles(repository: string, directory?: string): SourceFiles {
  const git = (args: readonly string[], input?: string): Buffer => {
    const { status, stdout } = runGit(['--git-dir', repository, ...args], { input });
    if (status !== 0) throw damaged(repository);
    return stdout;
  };
  const prefix = directory ? `${posix.normalize(directory).replace(/\/$/, '')}/` : '';
  const listed = parseStaged(git(['ls-files', '--stage', '-z']))
    .filter(({ path }) => path.startsWith(prefix))
    .map((file) => ({ ...file, path: file.path.slice(prefix.length) }));
  const isRepository = ({ mode }: { mode: string }): boolean => mode === '160000';
  const blobs = listed.filter((file) => !isRepository(file));

  const files: FileTree = new Map();
  const links = new Map<string, string>();
  const output = git(['cat-file', '--batch'], blobs.map(({ id }) => `${id}\n`).join(''));
  let offset = 0;
  for (const { path, mode } of blobs) {
    // 每个对象是一行「哈希 类型 字节数」，接着是内容和一个换行。
    const start = output.indexOf('\n', offset) + 1;
    const size = Number(output.toString('latin1', offset, start).split(' ')[2]);
    if (!Number.isInteger(size)) throw damaged(repository);
    const bytes = output.subarray(start, start + size);
    offset = start + size + 1;
    if (mode === '120000') links.set(path, bytes.toString());
    else files.set(path, { bytes, executable: mode === '100755' });
  }
  return withLinks(files, links, listed.filter(isRepository).map(({ path }) => `${path}/`));
}

function damaged(repository: string): CommandError {
  return new CommandError(`缓存 ${repository} 已损坏，请删除后重试`);
}

interface ListedFile {
  /** 以 / 结尾的是嵌套的 Git 仓库。 */
  readonly path: string;
  /** Git 记录的可执行位；没有时以磁盘为准。 */
  readonly executable?: boolean;
}

/** 不在 Git 仓库里时返回 undefined。 */
function listGitFiles(directory: string): ListedFile[] | undefined {
  const list = (...args: string[]) => runGit(['-C', directory, 'ls-files', '-z', ...args]);
  const staged = list('--stage');
  if (staged.status !== 0) {
    if (!insideRepository(directory)) return undefined;
    const reason = staged.error ? '没有找到 git，请先安装' : staged.stderr.toString().trim();
    throw new CommandError(`Git 读不了 ${directory}：${reason}`);
  }
  const onDisk = tracksFileMode(directory);
  return [
    ...parseStaged(staged.stdout).map(({ path, mode }) => {
      if (mode === '160000') return { path: `${path}/` };
      return onDisk ? { path } : { path, executable: mode === '100755' };
    }),
    ...splitPaths(list('--others', '--exclude-standard').stdout).map((path) => ({ path })),
  ];
}

function insideRepository(directory: string): boolean {
  if (existsSync(join(directory, '.git'))) return true;
  const parent = dirname(directory);
  return parent !== directory && insideRepository(parent);
}

/** 上级路径变成了文件时报的是 ENOTDIR，同样当作不存在。 */
function lstat(file: string): Stats | undefined {
  try {
    return lstatSync(file);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

/** 把指向目录内的符号链接换成目标的内容。只在清单内部解析，所以读不到目录外的文件。 */
function withLinks(
  files: FileTree,
  links: ReadonlyMap<string, string>,
  nested: readonly string[],
): SourceFiles {
  const visited = new Set<string>();
  const expand = (path: string): void => {
    if (visited.has(path)) return;
    visited.add(path);
    const target = follow(links, path);
    if (target === undefined) return;
    // 目标目录里还有链接时先处理它们。
    for (const other of links.keys()) if (other.startsWith(`${target}/`)) expand(other);
    const entry = files.get(target);
    if (entry) files.set(path, entry);
    for (const [name, child] of subtree(files, target)) files.set(`${path}/${name}`, child);
  };
  for (const path of links.keys()) expand(path);

  return {
    files: new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1))),
    links: [...links.keys()].map((path) => ({
      path,
      resolved: files.has(path) || subtree(files, path).size > 0,
    })),
    nested,
  };
}

/** 逐级解析路径里的符号链接，得到真正的位置。绝对路径、越出根目录或成环时没有结果。 */
function follow(links: ReadonlyMap<string, string>, path: string): string | undefined {
  const rest = path.split('/');
  const place: string[] = [];
  for (let hops = 0; rest.length > 0; ) {
    const segment = rest.shift()!;
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (place.pop() === undefined) return undefined;
      continue;
    }
    place.push(segment);
    const target = links.get(place.join('/'));
    if (target === undefined) continue;
    if (/^([a-z]:)?\//i.test(target) || ++hops > 40) return undefined;
    place.pop();
    rest.unshift(...target.split('/'));
  }
  return place.join('/');
}
