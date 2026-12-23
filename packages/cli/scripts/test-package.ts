/** npm 包的内容和可用性：从空的 dist 打包，装到临时目录，再用装好的 CLI 走一遍。 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const monorepoRoot = join(cliRoot, '..', '..');
const temp = mkdtempSync(join(tmpdir(), 'agent-plugkit-package-'));

function run(directory: string, command: string, ...args: string[]): string {
  const { status, stdout, stderr } = spawnSync(command, args, { cwd: directory, encoding: 'utf8' });
  assert.equal(status, 0, `${command} ${args.join(' ')} 失败：\n${stdout}${stderr}`);
  return stdout;
}

function filesIn(directory: string): string[] {
  return readdirSync(join(cliRoot, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== '.DS_Store')
    .map((entry) => join(entry.parentPath, entry.name).slice(cliRoot.length + 1));
}

assert.equal(
  readFileSync(join(cliRoot, 'LICENSE'), 'utf8'),
  readFileSync(join(monorepoRoot, 'LICENSE'), 'utf8'),
  '两份 LICENSE 必须一致',
);

// 打包前自动重新构建，包里只有源码的编译结果和 resources/。
rmSync(join(cliRoot, 'dist'), { recursive: true, force: true });
const [packed] = JSON.parse(
  run(monorepoRoot, 'npm', 'pack', '--workspace', 'agent-plugkit', '--json', '--silent', '--pack-destination', temp),
) as [{ filename: string; files: { path: string; mode: number }[] }];
assert.deepEqual(
  packed.files.map(({ path }) => path).sort(),
  [
    'LICENSE',
    'README.md',
    'package.json',
    ...filesIn('resources'),
    ...filesIn('src').flatMap((path) =>
      ['.js', '.js.map', '.d.ts'].map((type) => path.replace(/^src(.*)\.ts$/, `dist$1${type}`)),
    ),
  ].sort(),
);
assert.equal(packed.files.find(({ path }) => path === 'dist/cli.js')?.mode, 0o755);

// 内置的 plugkit、官方 Schema 和运行时都要能从安装位置找到。
writeFileSync(join(temp, 'package.json'), '{"private":true}\n');
run(temp, 'npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', join(temp, packed.filename));
const cli = join(temp, 'node_modules/.bin/agent-plugkit');
const { version } = JSON.parse(readFileSync(join(cliRoot, 'package.json'), 'utf8')) as { version: string };
assert.equal(run(temp, cli, '--version').trim(), version);
const market = join(temp, 'market');
mkdirSync(market);
run(market, cli, 'init', 'demo');
run(market, cli, 'new', 'guard', '--hooks');
run(market, cli, 'build');
run(market, cli, 'build', '--check');

rmSync(temp, { recursive: true, force: true });
console.log('✓ npm 包内容正确，安装后可以使用');
