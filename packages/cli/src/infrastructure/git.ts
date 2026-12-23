/** 调用 Git 的唯一入口。 */

import { spawnSync, type SpawnSyncReturns, type StdioOptions } from 'node:child_process';

/**
 * 在 Git hook 里运行时，这些变量指向正在提交的仓库，会让我们的命令读写错仓库。
 * 名单来自 `git rev-parse --local-env-vars`，只留下传递 `-c` 配置的两个。
 */
const REPOSITORY_VARIABLES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
];

/**
 * 插件目录的内容可能来自别人：里面的文件凑成仓库的样子时不当作仓库，仓库配置里的命令也不执行。
 */
const SAFE_CONFIG = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false'];

export function runGit(
  args: readonly string[],
  options: { readonly input?: string; readonly stdio?: StdioOptions } = {},
): SpawnSyncReturns<Buffer> {
  const env = { ...process.env };
  for (const name of REPOSITORY_VARIABLES) delete env[name];
  return spawnSync('git', [...SAFE_CONFIG, ...args], { env, maxBuffer: Infinity, ...options });
}

export interface StagedFile {
  readonly path: string;
  readonly mode: string;
  readonly id: string;
}

/** 解析 `git ls-files --stage -z`：每条是「模式 对象 阶段 TAB 路径」。 */
export function parseStaged(output: Buffer): StagedFile[] {
  return splitPaths(output).map((line) => {
    const tab = line.indexOf('\t');
    const [mode = '', id = ''] = line.slice(0, tab).split(' ');
    return { path: line.slice(tab + 1), mode, id };
  });
}

/** 拆开带 `-z` 的输出。 */
export function splitPaths(output: Buffer): string[] {
  return output.toString('utf8').split('\0').filter(Boolean);
}

/** Git 提交时是否按磁盘上的权限记录可执行位。Windows 和部分挂载的磁盘上不是，只认索引里的记录。 */
export function tracksFileMode(directory: string): boolean {
  if (process.platform === 'win32') return false;
  const { stdout } = runGit(['-C', directory, 'config', '--type=bool', 'core.fileMode']);
  return stdout?.toString().trim() !== 'false';
}
