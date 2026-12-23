/** 按 marketplace.yaml 里的来源读取插件文件，外部 Git 仓库按地址和提交缓存。 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CommandError } from '../core/errors.js';
import {
  authorizeExistingDirectory,
  resolveAuthorizedPath,
} from '../infrastructure/authorized-path.js';
import { runGit } from '../infrastructure/git.js';
import {
  readRepositoryFiles,
  readSourceFiles,
  type SourceFiles,
} from '../infrastructure/source-files.js';
import type { MarketplaceEntry } from '../schema/marketplace.js';

export interface GitSource {
  readonly url: string;
  readonly path?: string;
  readonly ref?: string;
  readonly sha: string;
}

export interface PluginSource {
  readonly content: SourceFiles;
  /** 来自别的仓库时才有。 */
  readonly git?: GitSource;
}

export function isLocal({ source }: MarketplaceEntry): boolean {
  return source.startsWith('.');
}

/** `github:owner/repo` 换成完整地址，其余写法原样交给 Git 和客户端。 */
export function gitUrl({ source }: MarketplaceEntry): string {
  return source.replace(/^github:(.+?)(\.git)?$/, 'https://github.com/$1.git');
}

export function readSource(root: string, entry: MarketplaceEntry): PluginSource {
  if (isLocal(entry)) return { content: readSourceFiles(localDirectory(root, entry.source)) };
  const { path, ref, sha } = entry;
  if (!sha) {
    throw new CommandError(`${entry.source} 还没有锁定提交，请先运行 agent-plugkit update`);
  }
  const url = gitUrl(entry);
  const content = readRepositoryFiles(fetchCommit(url, sha), path);
  if (path && content.files.size === 0) {
    throw new CommandError(`找不到插件目录 ${entry.source} 的 ${path}`);
  }
  return { content, git: { url, ...(path && { path }), ...(ref && { ref }), sha } };
}

/** 查询 ref 当前指向的提交；没有 ref 时取默认分支。 */
export function latestCommit(entry: MarketplaceEntry): string {
  const { ref = 'HEAD' } = entry;
  if (/^[0-9a-f]{40}$/.test(ref)) return ref;
  const url = gitUrl(entry);
  const lines = git(`无法访问 ${url}`, 'ls-remote', '--', url, ref, `${ref}^{}`);
  const commits = new Map(
    lines
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t').reverse() as [string, string]),
  );
  // 附注标签本身是一个对象，`^{}` 才是它指向的提交。
  const names = [`refs/tags/${ref}^{}`, `refs/tags/${ref}`, `refs/heads/${ref}`, `${ref}^{}`, ref];
  const name = names.find((candidate) => commits.has(candidate));
  if (!name) throw new CommandError(`${url} 里没有分支或标签 ${ref}`);
  return commits.get(name)!;
}

function localDirectory(root: string, path: string): string {
  try {
    const authorized = authorizeExistingDirectory(root);
    if (path === '.') return authorized.canonicalPath;
    return authorizeExistingDirectory(resolveAuthorizedPath(authorized, path)).canonicalPath;
  } catch (error) {
    throw new CommandError(`找不到插件目录 ${path}：${(error as Error).message}`);
  }
}

/**
 * 把一个提交取回缓存，返回只有对象库和索引的裸仓库。缓存同时按地址区分：换一个地址就要
 * 重新拉取，否则别的仓库只要声称有同一个提交，就能借走缓存里的私有内容。
 */
function fetchCommit(url: string, sha: string): string {
  const cache = join(cacheDirectory(), 'sources');
  const address = createHash('sha256').update(url).digest('hex').slice(0, 16);
  const target = join(cache, `${sha}-${address}`);
  if (existsSync(target)) return target;

  mkdirSync(cache, { recursive: true });
  const work = mkdtempSync(join(cache, '.fetching-'));
  const run = (...args: string[]): string =>
    git(`无法从 ${url} 取得提交 ${sha}`, '--git-dir', work, ...args);
  try {
    run('init', '--quiet', '--bare');
    try {
      run('fetch', '--quiet', '--depth=1', '--', url, sha);
    } catch {
      // 有些服务器不允许按提交拉取，这时取回分支和标签的完整历史。
      run('fetch', '--quiet', '--tags', '--', url, '+refs/heads/*:refs/heads/*');
    }
    run('read-tree', sha); // 列出文件，同时由 Git 拒绝带 .. 或 .git 的路径
    renameSync(work, target);
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    if (existsSync(target)) return target; // 另一个进程先完成了
    throw error;
  }
  return target;
}

function cacheDirectory(): string {
  const base =
    process.env.XDG_CACHE_HOME ||
    (process.platform === 'win32' && process.env.LOCALAPPDATA) ||
    join(homedir(), '.cache');
  return join(base, 'agent-plugkit');
}

/** 运行会访问网络的 Git 命令。凭据提示和错误直接显示给用户。 */
function git(failure: string, ...args: string[]): string {
  const { status, error, stdout } = runGit(args, { stdio: ['inherit', 'pipe', 'inherit'] });
  if (status === 0) return stdout.toString('utf8');
  const missing = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  throw new CommandError(missing ? '没有找到 git，请先安装' : failure);
}
