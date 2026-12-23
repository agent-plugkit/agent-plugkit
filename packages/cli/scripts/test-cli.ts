/**
 * CLI 的端到端测试：每个用例在临时目录里写一个市场，运行真实命令，再检查输出和生成的文件。
 * 用例互不依赖，并发执行。
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { webRepository } from '../src/adapters/dsh.js';
import { schemaErrors, schemaId } from '../src/schema/agent-plugins.js';
import { dshErrors } from '../src/schema/dsh.js';
import { marketplaceErrors } from '../src/schema/marketplace.js';

type Json = Record<string, any>;
type Files = Record<string, string | Json>;

const windows = process.platform === 'win32';
const cliRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const tsx = createRequire(import.meta.url).resolve('tsx/cli');
const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-plugkit-cli-')));
const RUNTIME = 'io.github.agent-plugkit/runtime.mjs';
const EXTENSION = 'io.github.agent-plugkit';

/** 测试不受本机 Git 配置和 npm 环境影响，外部仓库的缓存也放在临时目录。 */
const environment: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  NO_COLOR: '1',
  FORCE_COLOR: undefined,
  INIT_CWD: undefined,
  XDG_CACHE_HOME: join(temp, 'cache'),
  GIT_CONFIG_GLOBAL: '/dev/null', // Git for Windows 也认这个写法
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(directory: string, ...args: string[]): string {
  const stdio = 'pipe'; // 失败时错误里会带上 stderr，平时不用显示
  return execFileSync('git', args, { cwd: directory, env: environment, encoding: 'utf8', stdio }).trim();
}

/** 一个临时目录和在里面运行 CLI 的方法。 */
class Workspace {
  env: NodeJS.ProcessEnv = environment;

  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true });
  }

  path(path: string): string {
    return join(this.root, path);
  }

  write(files: Files): this {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(this.path(path)), { recursive: true });
      writeFileSync(
        this.path(path),
        typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
      );
    }
    return this;
  }

  text(path: string): string {
    return readFileSync(this.path(path), 'utf8');
  }

  json(path: string): Json {
    return JSON.parse(this.text(path)) as Json;
  }

  has(path: string): boolean {
    return existsSync(this.path(path));
  }

  /** 目录下的全部文件，路径以 / 分隔。 */
  files(directory: string): string[] {
    if (!this.has(directory)) return [];
    return readdirSync(this.path(directory), { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) =>
        join(entry.parentPath, entry.name).slice(this.path(directory).length + 1).split(sep).join('/'),
      )
      .sort();
  }

  /** 初始化为 Git 仓库并提交现有文件。 */
  commit(message = 'change'): this {
    if (!this.has('.git')) git(this.root, 'init', '--quiet', '--initial-branch=main');
    git(this.root, 'add', '--all');
    git(this.root, 'commit', '--quiet', '--message', message);
    return this;
  }

  /** 运行一个程序；没有安装时 code 为 undefined。 */
  async spawn(command: string, ...args: string[]): Promise<{ code?: number | null; output: string }> {
    const child = spawn(command, args, {
      cwd: this.root,
      env: this.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    const code = await new Promise<number | null | undefined>((resolve, reject) => {
      child.on('close', resolve);
      child.on('error', (error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' ? resolve(undefined) : reject(error),
      );
    });
    return { code, output: Buffer.concat(chunks).toString() };
  }

  run(...args: string[]): Promise<{ code?: number | null; output: string }> {
    return this.spawn(process.execPath, tsx, join(cliRoot, 'src/cli.ts'), ...args);
  }

  async ok(...args: string[]): Promise<string> {
    const { code, output } = await this.run(...args);
    assert.equal(code, 0, `${args.join(' ')} 应当成功：\n${output}`);
    return output;
  }

  async fails(...args: string[]): Promise<string> {
    const { code, output } = await this.run(...args);
    assert.equal(code, 1, `${args.join(' ')} 应当以 1 退出：\n${output}`);
    return output;
  }
}

const tests: [name: string, run: (space: Workspace) => Promise<void>][] = [];
function test(name: string, run: (space: Workspace) => Promise<void>): void {
  tests.push([name, run]);
}

// --- 样例 ---

const skill = (name: string, frontmatter = ''): string =>
  `---\nname: ${name}\ndescription: Skill ${name}\n${frontmatter}---\n\n# ${name}\n`;
const manifest = (name: string, fields: Json = {}, version: '1.0.0' | '1.1.0' = '1.0.0'): Json => ({
  $schema: schemaId('plugin', version),
  name,
  ...fields,
});
const mcp = (mcpServers: Json, version: '1.0.0' | '1.1.0' = '1.0.0'): Json => ({
  $schema: schemaId('mcp', version),
  mcpServers,
});
const hooks = (events: Json): Json => ({ $schema: schemaId('hooks', '1.1.0'), hooks: events });
/** 把一组插件内文件放到某个目录下。 */
const at = (directory: string, files: Files): Files =>
  Object.fromEntries(Object.entries(files).map(([path, content]) => [`${directory}/${path}`, content]));
const market = (plugins: string, rest = ''): Files => ({
  'marketplace.yaml': `name: test-market\n${rest}plugins:\n${plugins}`,
});
/** 只要有 MCP 服务器，Claude Code、Cursor 和 Grok 就需要适配包。 */
const remote = mcp({ docs: { type: 'sse', url: 'https://example.com/sse' } });

const head = ({ root }: Workspace): string => git(root, 'rev-parse', 'HEAD');
/** 把约定的地址指到本地仓库，不访问网络。 */
function redirect(repositories: Record<string, Workspace>): NodeJS.ProcessEnv {
  const entries = Object.entries(repositories);
  const env: NodeJS.ProcessEnv = { ...environment, GIT_CONFIG_COUNT: `${entries.length}` };
  for (const [index, [url, { root }]] of entries.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = `url.${pathToFileURL(root).href}.insteadOf`;
    env[`GIT_CONFIG_VALUE_${index}`] = url;
  }
  return env;
}

// --- 命令行 ---

test('版本、帮助和错误', async (space) => {
  const { version } = JSON.parse(readFileSync(join(cliRoot, 'package.json'), 'utf8')) as Json;
  assert.equal((await space.ok('--version')).trim(), version);
  const help = await space.ok('--help');
  for (const command of ['init', 'new', 'validate', 'build', 'update', 'install']) {
    assert.match(help, new RegExp(`^  ${command} `, 'm'));
  }
  assert.match(await space.fails('build'), /没有找到 marketplace\.yaml；用 agent-plugkit init 创建市场/);
  assert.match(await space.fails('release-local'), /unknown command/);
});

test('通过 npm script 运行：市场取自工作目录，命令行里的路径以用户所在目录为准', async (space) => {
  const notes = at('notes', { 'plugin.json': manifest('notes'), 'skills/a/SKILL.md': skill('a') });
  const inside = new Workspace(space.path('market')).write({ ...market('  - source: ./notes\n'), ...notes });
  inside.env = { ...environment, INIT_CWD: space.root };
  await inside.ok('build');
  await inside.ok('validate', 'market/notes');
  await inside.fails('validate', 'notes');
  await inside.ok('--root', 'market', 'build', '--check');
  await inside.fails('--root', 'elsewhere', 'build');
});

test('init 建立可以直接构建的市场', async (space) => {
  await space.ok('init', 'my-market', '--owner', 'Acme');
  assert.deepEqual(parse(space.text('marketplace.yaml')), {
    name: 'my-market',
    owner: { name: 'Acme' },
    plugins: [{ source: './plugins/plugkit', category: 'Tooling' }],
  });
  assert.deepEqual(space.files('plugins/plugkit'), [
    'plugin.json',
    'skills/maintain/SKILL.md',
    'skills/setup/SKILL.md',
  ]);
  const output = await space.ok('validate');
  assert.match(output, /直接使用源包：Claude Code、Codex、Cursor、Grok、Copilot \/ VS Code/);
  assert.doesNotMatch(output, /⚠/);
  await space.ok('build');
  await space.ok('build', '--check');

  const before = space.text('marketplace.yaml');
  assert.match(await space.fails('init', 'other'), /marketplace\.yaml 已存在/);
  assert.equal(space.text('marketplace.yaml'), before);
});

test('init 从目录名推导名字，不覆盖已有的 plugkit', async (space) => {
  const named = new Workspace(space.path('My Market!'));
  named.write({ 'plugins/plugkit/plugin.json': manifest('plugkit') });
  assert.match(await named.ok('init'), /plugins\/plugkit 已存在，保留现有内容/);
  assert.equal(parse(named.text('marketplace.yaml')).name, 'my-market');
  assert.deepEqual(named.files('plugins'), ['plugkit/plugin.json']);

  const unnamed = new Workspace(space.path('市场'));
  assert.match(await unnamed.fails('init'), /请写成 agent-plugkit init <name>/);
  assert.match(await unnamed.fails('init', 'Bad_Name'), /name: 须为/);
  assert.deepEqual(unnamed.files('.'), []);
});

test('new 新建插件并登记，保留 marketplace.yaml 的注释', async (space) => {
  await space.ok('init', 'my-market', '--no-plugkit', '--owner', 'Acme');
  assert.equal(space.has('plugins'), false);
  space.write({ 'marketplace.yaml': `# 说明\n${space.text('marketplace.yaml')}` });
  await space.ok('new', 'notes');
  mkdirSync(space.path('docs'));
  await space.ok('--root', 'docs', 'new', 'guard', '--hooks');

  const text = space.text('marketplace.yaml');
  assert.match(text, /^# 说明\n/);
  assert.match(text, /\nplugins:\n  - source: \.\/plugins\/notes\n  - source: \.\/plugins\/guard\n$/);
  assert.equal(space.json('plugins/notes/plugin.json').$schema, schemaId('plugin', '1.0.0'));
  assert.deepEqual(space.json('plugins/notes/plugin.json').author, { name: 'Acme' });
  assert.equal(space.json('plugins/guard/plugin.json').$schema, schemaId('plugin', '1.1.0'));
  assert.doesNotMatch(await space.ok('validate'), /⚠/);
  await space.ok('build');

  assert.match(await space.fails('new', 'notes'), /\.\/plugins\/notes 已存在/);
  assert.match(await space.fails('new', '../escape'), /插件名 \.\.\/escape 无效/);
  assert.equal(space.text('marketplace.yaml'), text);

  const flat = 'name: my-market\nplugins:\n- source: ./plugins/notes # 不缩进的写法\n';
  space.write({ 'marketplace.yaml': flat });
  await space.ok('new', 'extra');
  assert.equal(space.text('marketplace.yaml'), `${flat}- source: ./plugins/extra\n`);
});

// --- 各客户端拿到什么 ---

test('只含 Skills 的 1.0.0 插件：各客户端都直接引用源包', async (space) => {
  const author = { name: 'Acme', email: 'a@example.com' };
  space.write({
    ...market(
      '  - source: ./tools/notes\n    category: Writing\n',
      'displayName: Test Market\ndescription: For tests\nowner: { name: Acme, email: a@example.com }\n',
    ),
    ...at('tools/notes', {
      'plugin.json': manifest('notes', {
        version: '1.2.0',
        description: 'Take notes',
        author,
        homepage: 'https://example.com',
        keywords: ['notes'],
        extensions: { 'com.openai': { interface: { displayName: 'Notes' } } },
      }),
      'skills/notes/SKILL.md': skill('notes'),
      'skills/notes/references/format.md': 'format\n',
    }),
  });
  // Codex 看到 interface 就不再展示标准字段，只写一部分会丢掉描述。
  assert.match(await space.ok('validate'), /Codex：.*缺少 shortDescription/);
  await space.ok('build');
  assert.equal(space.has('generated'), false);
  assert.equal(space.has('dsh-market.json'), false);

  const owner = author;
  const shared = {
    name: 'notes',
    version: '1.2.0',
    description: 'Take notes',
    author,
    homepage: 'https://example.com',
    keywords: ['notes'],
    category: 'Writing',
  };
  const local = { ...shared, source: './tools/notes' };
  assert.deepEqual(space.json('.claude-plugin/marketplace.json'), {
    name: 'test-market',
    owner,
    description: 'For tests',
    plugins: [local],
  });
  const metadata = { description: 'For tests' };
  for (const file of ['.cursor-plugin/marketplace.json', '.github/plugin/marketplace.json']) {
    assert.deepEqual(space.json(file), { name: 'test-market', owner, metadata, plugins: [local] });
  }
  assert.deepEqual(space.json('.grok-plugin/marketplace.json'), {
    name: 'test-market',
    owner,
    description: 'For tests',
    plugins: [{ ...shared, source: { type: 'local', path: './tools/notes' } }],
  });
  assert.deepEqual(space.json('.agents/plugins/marketplace.json'), {
    name: 'test-market',
    interface: { displayName: 'Test Market' },
    plugins: [
      {
        name: 'notes',
        description: 'Take notes',
        version: '1.2.0',
        interface: { displayName: 'Notes', shortDescription: 'Take notes', developerName: 'Acme' },
        source: { source: 'local', path: './tools/notes' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Writing',
      },
    ],
  });
});

test('MCP：远程和从注册表启动的直接翻译，其余经过运行时', async (space) => {
  const servers = {
    docs: { type: 'streamable-http', url: 'https://example.com/mcp', headers: { 'X-Team': 'a' } },
    events: { type: 'sse', url: 'https://example.com/sse' },
    fetch: { type: 'stdio', command: 'uvx', args: ['mcp-server-fetch'], env: { LEVEL: '1' } },
    files: { type: 'stdio', command: 'uvx', args: ['server', '--config', './config.toml'] },
    local: { type: 'stdio', command: 'node', args: ['server.mjs'], cwd: './server' },
  };
  const { files: _, local: __, ...direct } = servers;
  space.write({
    ...market('  - source: ./a\n  - source: ./b\n'),
    ...at('a', { 'plugin.json': manifest('a'), 'mcp.json': mcp(servers), 'server/server.mjs': '' }),
    ...at('b', { 'plugin.json': manifest('b'), 'mcp.json': mcp(direct) }),
  });
  const output = await space.ok('validate');
  assert.match(output, /a\n  直接使用源包：Codex、Copilot \/ VS Code\n  使用适配包：Claude Code、Cursor、Grok\n/);
  assert.equal(output.match(/需要 Node\.js 18/g)?.length, 1, 'b 不需要 Node');
  await space.ok('build');

  // 直接启动的服务器同样能读到标准的环境变量；Cursor 没有数据目录可给。
  const fetch = (root: string, data?: string): Json => ({
    command: 'uvx',
    args: ['mcp-server-fetch'],
    env: { LEVEL: '1', PLUGIN_ROOT: `\${${root}}`, ...(data && { PLUGIN_DATA: `\${${data}}` }) },
  });
  const bridged = (root: string, name: string): Json => ({
    command: 'node',
    args: [`\${${root}}/${RUNTIME}`, 'mcp', name],
  });
  assert.deepEqual(space.json('generated/claude/a/.mcp.json').mcpServers, {
    docs: { type: 'http', url: 'https://example.com/mcp', headers: { 'X-Team': 'a' } },
    events: { type: 'sse', url: 'https://example.com/sse' },
    fetch: fetch('CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA'),
    files: bridged('CLAUDE_PLUGIN_ROOT', 'files'),
    local: bridged('CLAUDE_PLUGIN_ROOT', 'local'),
  });
  assert.deepEqual(space.json('generated/cursor/a/mcp.json').mcpServers, {
    docs: { url: 'https://example.com/mcp', headers: { 'X-Team': 'a' } },
    events: { url: 'https://example.com/sse' },
    fetch: fetch('CURSOR_PLUGIN_ROOT'),
    files: bridged('CURSOR_PLUGIN_ROOT', 'files'),
    local: bridged('CURSOR_PLUGIN_ROOT', 'local'),
  });
  const grok = space.json('generated/grok/a/.mcp.json').mcpServers;
  assert.deepEqual(grok.fetch, fetch('GROK_PLUGIN_ROOT', 'GROK_PLUGIN_DATA'));
  assert.deepEqual(grok.local, {
    ...bridged('GROK_PLUGIN_ROOT', 'local'),
    env: { GROK_PLUGIN_DATA: '${GROK_PLUGIN_DATA}' },
  });
  assert.deepEqual(space.json(`generated/claude/a/${EXTENSION}/runtime.json`), {
    client: 'claude',
    marketplace: 'test-market',
    plugin: 'a',
    mcpServers: { files: servers.files, local: servers.local },
  });
  // 每个客户端只认一份配置，不留标准的 mcp.json 或别家的写法。
  assert.deepEqual(space.files('generated/claude/a'), [
    '.claude-plugin/plugin.json',
    '.mcp.json',
    `${EXTENSION}/runtime.json`,
    RUNTIME,
    'server/server.mjs',
  ]);
  assert.deepEqual(space.files('generated/cursor/b'), ['.cursor-plugin/plugin.json', 'mcp.json']);
  // 经过运行时的包有自己的清单，Claude Code 的索引里不再写 version。
  assert.deepEqual(space.json('.claude-plugin/marketplace.json').plugins[0], {
    name: 'a',
    source: './generated/claude/a',
  });
});

test('hooks：各客户端的原生写法', async (space) => {
  const hint = { [EXTENSION]: { timeout: 7, statusMessage: 'Checking' } };
  space.write({
    ...market('  - source: ./guard\n'),
    ...at('guard', {
      'plugin.json': manifest(
        'guard',
        {
          version: '1.0.0',
          displayName: 'Guard',
          privacyPolicyUrl: 'https://example.com/privacy',
          author: { name: 'Acme', email: 'not an email' },
          homepage: 'not a url',
          extensions: {
            'com.openai': {
              interface: { displayName: 'Guard for Codex', websiteUrl: 'https://example.com/guard' },
            },
          },
        },
        '1.1.0',
      ),
      'hooks.json': hooks({
        PreToolUse: [{ command: 'node', args: ['check.mjs'], extensions: hint }],
        PostToolUse: [{ command: 'node', args: ['review.mjs'] }],
      }),
      'check.mjs': '',
      'review.mjs': '',
      'assets/icon.png': 'png',
      'assets/icon.svg': '<svg/>',
      'skills/guard/SKILL.md': skill('guard'),
    }),
  });
  const output = await space.ok('validate');
  assert.match(output, /使用适配包：Claude Code、Codex、Cursor、Grok/);
  assert.match(output, /Codex：hooks 要由使用者在 \/hooks 里信任后才会执行/);
  assert.match(output, /Codex：PreToolUse 不能主动放行.*MCP 工具名里字母、数字以外的字符都是 "_"/);
  assert.match(output, /Claude Code：PostToolUse MCP 工具名里字母、数字、"-" 以外的字符都是 "_"/);
  assert.doesNotMatch(output, /只认 1\.0\.0/, '用了 hooks 就离不开 1.1.0，不用提醒');
  assert.match(output, /Claude Code、Cursor、Grok：略去了 plugin\.json 的 author\.email，它不是邮箱地址/);
  assert.match(output, /Claude Code、Cursor、Grok：略去了 plugin\.json 的 homepage，它不是完整的网址/);
  await space.ok('build');

  const spawned = (root: string, event: string, timeout: number, more: Json = {}): Json => ({
    type: 'command',
    command: 'node',
    args: [`\${${root}}/${RUNTIME}`, 'hook', event, '0'],
    timeout,
    ...more,
  });
  const grouped = (handler: Json): Json[] => [{ hooks: [handler] }];
  const review = grouped(spawned('CLAUDE_PLUGIN_ROOT', 'PostToolUse', 600));
  assert.deepEqual(space.json('generated/claude/guard/hooks/hooks.json'), {
    hooks: {
      PreToolUse: grouped(
        spawned('CLAUDE_PLUGIN_ROOT', 'PreToolUse', 7, { statusMessage: 'Checking' }),
      ),
      PostToolUse: review,
      PostToolUseFailure: review,
    },
  });
  // Grok 会把 statusMessage 当成错误。
  assert.deepEqual(
    space.json('generated/grok/guard/hooks/hooks.json').hooks.PreToolUse,
    grouped(spawned('GROK_PLUGIN_ROOT', 'PreToolUse', 7)),
  );
  const cursor = (event: string, timeout: number): Json => ({
    command: `node "\${CURSOR_PLUGIN_ROOT}/${RUNTIME}" hook ${event} 0`,
    timeout,
  });
  assert.deepEqual(space.json('generated/cursor/guard/hooks/hooks.json'), {
    version: 1,
    hooks: {
      preToolUse: [cursor('PreToolUse', 7)],
      postToolUse: [cursor('PostToolUse', 600)],
      postToolUseFailure: [cursor('PostToolUse', 600)],
    },
  });
  // Cursor 的清单可以带图标；不合它要求的邮箱和链接略去，否则整个插件会被拒绝。
  assert.deepEqual(space.json('generated/cursor/guard/.cursor-plugin/plugin.json'), {
    name: 'guard',
    displayName: 'Guard',
    version: '1.0.0',
    author: { name: 'Acme' },
    logo: 'assets/icon.png',
  });

  const codex = space.json('generated/codex/guard/plugin.json');
  assert.deepEqual(schemaErrors('plugin', '1.0.0', codex), []);
  assert.deepEqual(codex.extensions['com.openai'], {
    interface: {
      displayName: 'Guard for Codex',
      developerName: 'Acme',
      // 两种写法同时出现时，Codex 会当成重复字段拒绝整个插件。
      websiteURL: 'https://example.com/guard',
      privacyPolicyURL: 'https://example.com/privacy',
      composerIcon: './assets/icon.png',
      logo: './assets/icon.png',
    },
    hooks: {
      hooks: {
        PreToolUse: grouped({
          type: 'command',
          command: `node "$PLUGIN_ROOT/${RUNTIME}" hook PreToolUse 0`,
          commandWindows: `node "\${PLUGIN_ROOT}/${RUNTIME}" hook PreToolUse 0`,
          timeout: 7,
          statusMessage: 'Checking',
        }),
        PostToolUse: grouped({
          type: 'command',
          command: `node "$PLUGIN_ROOT/${RUNTIME}" hook PostToolUse 0`,
          commandWindows: `node "\${PLUGIN_ROOT}/${RUNTIME}" hook PostToolUse 0`,
          timeout: 600,
        }),
      },
    },
  });
  for (const client of ['claude', 'codex', 'cursor', 'grok']) {
    assert.equal(space.has(`generated/${client}/guard/hooks.json`), false, client);
  }
  assert.equal(space.json('.github/plugin/marketplace.json').plugins[0].source, './guard');
  // Claude Code 以适配包自己的清单为准，索引里再写 version 会被它的校验器警告。
  assert.equal('version' in space.json('.claude-plugin/marketplace.json').plugins[0], false);
  assert.equal(space.json('.cursor-plugin/marketplace.json').plugins[0].version, '1.0.0');
});

test('扩展目录只影响对应的客户端', async (space) => {
  const own = { type: 'command', command: 'true' };
  space.write({
    ...market('  - source: ./kit\n'),
    ...at('kit', {
      'plugin.json': manifest('kit', { version: '1.0.0', keywords: ['a'] }, '1.1.0'),
      'hooks.json': hooks({ Stop: [{ command: 'node', args: ['stop.mjs'] }] }),
      'stop.mjs': '',
      'skills/kit/SKILL.md': skill('kit'),
      ...at(EXTENSION, {
        'claude/agents/reviewer.md': 'reviewer\n',
        'claude/.lsp.json': { go: { command: 'gopls' } },
        'claude/.claude-plugin/plugin.json': { keywords: ['b'], outputStyles: './styles' },
        'claude/hooks/hooks.json': { hooks: { Stop: [{ hooks: [own] }], Notification: [] } },
        'claude/skills/kit/SKILL.md': skill('kit', 'model: haiku\n'),
        'codex/mcp.json': mcp({ only: { type: 'streamable-http', url: 'https://example.com' } }, '1.1.0'),
        'codex/plugin.json': {
          displayName: 'Kit for Codex',
          extensions: {
            'com.openai': {
              hooks: [{ hooks: { Stop: [{ hooks: [own] }] } }, './more.json'],
            },
          },
        },
        'codex/more.json': { hooks: { PreCompact: [{ hooks: [own] }] } },
        'codex/hooks/hooks.json': { hooks: { SubagentStop: [{ hooks: [own] }] } },
        // 放错了名字的文件要提醒；cursor/mcp.json 正是 Cursor 自己的格式。
        'codex/.mcp.json': {},
        'grok/hooks.json': {},
        'cursor/mcp.json': { mcpServers: {} },
        'copilot/com.github.copilot/agents/helper.md': 'helper\n',
      }),
    }),
  });
  const output = await space.ok('build');
  assert.match(output, /新增 generated\/copilot\/kit\//);
  assert.deepEqual(output.match(/\S+: \S+ 不读这个文件，请按它的格式写在 \S+/g), [
    `${EXTENSION}/codex/.mcp.json: Codex 不读这个文件，请按它的格式写在 ${EXTENSION}/codex/mcp.json`,
    `${EXTENSION}/grok/hooks.json: Grok 不读这个文件，请按它的格式写在 ${EXTENSION}/grok/hooks/hooks.json`,
  ]);

  assert.deepEqual(space.files('generated/claude/kit'), [
    '.claude-plugin/plugin.json',
    '.lsp.json',
    'agents/reviewer.md',
    'hooks/hooks.json',
    `${EXTENSION}/runtime.json`,
    RUNTIME,
    'skills/kit/SKILL.md',
    'stop.mjs',
  ]);
  assert.deepEqual(space.json('generated/claude/kit/.claude-plugin/plugin.json'), {
    name: 'kit',
    version: '1.0.0',
    keywords: ['b'], // 数组整体替换
    outputStyles: './styles',
  });
  const { Stop: stop, Notification: notification } = space.json('generated/claude/kit/hooks/hooks.json').hooks;
  assert.equal(stop.length, 2); // 标准 hook 在前，扩展里的追加在后
  assert.deepEqual(stop[1], { hooks: [own] });
  assert.deepEqual(notification, []);
  assert.match(space.text('generated/claude/kit/skills/kit/SKILL.md'), /model: haiku/);

  // Codex 的扩展内容同样要变成它能接受的 1.0.0，标准 hooks 不会被顶掉。
  assert.deepEqual(
    space.json('generated/codex/kit/mcp.json'),
    mcp({ only: { type: 'streamable-http', url: 'https://example.com' } }),
  );
  const codex = space.json('generated/codex/kit/plugin.json');
  assert.deepEqual(schemaErrors('plugin', '1.0.0', codex), []);
  const { interface: display, hooks: native } = codex.extensions['com.openai'];
  assert.equal(display.displayName, 'Kit for Codex');
  assert.match(native.hooks.Stop[0].hooks[0].command, /runtime\.mjs" hook Stop 0$/);
  assert.deepEqual(native.hooks.Stop.slice(1), [{ hooks: [own] }]);
  assert.deepEqual(native.hooks.PreCompact, [{ hooks: [own] }]);
  assert.deepEqual(native.hooks.SubagentStop, [{ hooks: [own] }]); // 标准包里 Codex 不会自己读这个文件
  assert.equal(space.has('generated/codex/kit/hooks/hooks.json'), false);
  for (const client of ['cursor', 'grok']) {
    assert.doesNotMatch(space.files(`generated/${client}/kit`).join(' '), /agents|\.lsp|\.mcp\.json/);
  }
  // Copilot 的适配包仍是完整的标准包。
  assert.deepEqual(space.files('generated/copilot/kit'), [
    'com.github.copilot/agents/helper.md',
    'hooks.json',
    'plugin.json',
    'skills/kit/SKILL.md',
    'stop.mjs',
  ]);
});

test('源包自带原生清单时直接引用；清单不合客户端要求时生成适配包', async (space) => {
  const native = { hooks: { PreCompact: [{ hooks: [{ type: 'command', command: 'true' }] }] } };
  space.write({
    ...market(['own', 'dotted', 'half', 'linked', 'twice'].map((name) => `  - source: ./${name}\n`).join('')),
    ...at('twice', {
      'plugin.json': manifest('twice', { extensions: { 'com.openai': { hooks: ['./hooks/hooks.json'] } } }),
      [`${EXTENSION}/codex/hooks/hooks.json`]: native,
    }),
    ...at('linked', {
      'plugin.json': manifest('linked', { extensions: { 'com.openai': { hooks: './hooks/hooks.json' } } }, '1.1.0'),
      'hooks/hooks.json': native,
      'skills/linked/SKILL.md': skill('linked'),
    }),
    ...at('half', {
      'plugin.json': manifest('half', { version: '1.0.0' }, '1.1.0'),
      'hooks.json': hooks({ PreToolUse: [{ command: 'node', args: ['check.mjs'] }] }),
      'check.mjs': '',
      '.claude-plugin/plugin.json': { name: 'half' },
      '.codex-plugin/plugin.json': { name: 'half', apps: './apps.json', interface: { displayName: 'Half' } },
    }),
    ...at('own', {
      'plugin.json': manifest('own', { version: '1.0.0' }),
      'mcp.json': mcp({ docs: { type: 'sse', url: 'https://example.com/sse' } }),
      '.claude-plugin/plugin.json': { name: 'own', version: '1.1.0' },
      '.mcp.json': { mcpServers: { docs: { type: 'sse', url: 'https://example.com/sse' } } },
    }),
    ...at('dotted', {
      'plugin.json': manifest('dot.ted', {
        author: { url: 'https://example.com', email: 'team@example.com' },
        homepage: 'example.com',
        repository: 'acme/dotted',
      }),
      'skills/dotted/SKILL.md': skill('dotted'),
      // 作者自己给 Cursor 补上了合格的写法。
      [`${EXTENSION}/cursor/.cursor-plugin/plugin.json`]: {
        author: { name: 'Acme' },
        homepage: 'https://example.com',
      },
    }),
  });
  const output = await space.ok('build');
  assert.match(output, /\.claude-plugin\/、\.mcp\.json 不属于标准/);
  // 自带的清单没有 hooks，标准 hooks 在那里不会运行，要让作者知道；own 的 MCP 有原生写法，不用提醒。
  assert.deepEqual(output.match(/\S+( Code)? 只看插件自带的 .+?；/g), [
    'Claude Code 只看插件自带的 .claude-plugin/plugin.json，不会读 hooks.json；',
  ]);
  const [own, dotted, half] = space.json('.claude-plugin/marketplace.json').plugins as Json[];
  // 两处的版本不同时 Claude Code 的校验器会警告，以插件自己的清单为准；它没写版本时才由索引给出。
  assert.deepEqual(own, { name: 'own', source: './own' });
  assert.deepEqual(half, { name: 'half', version: '1.0.0', source: './half' });
  assert.equal(space.json('.cursor-plugin/marketplace.json').plugins[0].version, '1.0.0');
  assert.deepEqual(dotted, { name: 'dot.ted', source: './dotted' });
  // Codex 总以标准清单为准，1.1.0 仍要降级；自带清单里只有这两项会被它采用。
  const { hooks: bridged, ...openai } = space.json('generated/codex/half/plugin.json').extensions['com.openai'];
  assert.deepEqual(Object.keys(bridged.hooks), ['PreToolUse']);
  assert.deepEqual(openai, { apps: './apps.json', interface: { displayName: 'Half' } });
  // 清单引用的原生 hooks 不会带进适配包，内容要写进清单。
  const linked = space.json('generated/codex/linked/plugin.json').extensions['com.openai'];
  assert.deepEqual(linked.hooks, native);
  assert.equal(space.has('generated/codex/linked/hooks/hooks.json'), false);
  assert.deepEqual(space.json('generated/codex/twice/plugin.json').extensions['com.openai'].hooks, native);
  // Cursor 会同时读 mcp.json 和 .mcp.json，只能留一份。
  assert.deepEqual(space.files('generated/cursor/own'), ['.cursor-plugin/plugin.json', 'mcp.json']);
  // Grok 不接受带点的名字，Cursor 要求 author.name。
  assert.equal(space.json('generated/grok/dot.ted/.grok-plugin/plugin.json').name, 'dot-ted');
  assert.equal(space.json('.grok-plugin/marketplace.json').plugins[1].name, 'dot-ted');
  assert.deepEqual(space.json('generated/cursor/dot.ted/.cursor-plugin/plugin.json'), {
    name: 'dot.ted',
    author: { name: 'Acme' },
    homepage: 'https://example.com',
  });
  const notes = await space.ok('validate');
  assert.match(notes, /  Grok：插件名里不能有 "\."，在这里叫 dot-ted\n/);
  assert.match(notes, /  Claude Code、Grok：略去了 plugin\.json 的 author，它缺少 name\n/);
  assert.doesNotMatch(notes, /author\.email/, '邮箱没有问题');
  assert.match(notes, /  Claude Code、Grok：略去了 plugin\.json 的 homepage，它不是完整的网址\n/);
  assert.match(notes, /  Claude Code、Cursor、Grok：略去了 plugin\.json 的 repository，它不是完整的网址\n/);
  // 标准 hooks 在 Claude Code 里根本不会运行，说明它们在那里的差别只会误导。
  assert.match(notes, /  Codex：PreToolUse /);
  assert.doesNotMatch(notes, /Claude Code：PreToolUse/);
});

test('只含 Skills 的 1.1.0 插件只为 Codex 多生成一份', async (space) => {
  space.write({
    ...market('  - source: ./notes\n'),
    ...at('notes', {
      'plugin.json': manifest(
        'notes',
        { displayName: 'Notes', description: 'Take notes', author: { name: 'Acme' } },
        '1.1.0',
      ),
      'skills/notes/SKILL.md': skill('notes'),
    }),
  });
  assert.match(await space.ok('validate'), /Codex：只认 1\.0\.0，所以多生成了一份副本/);
  await space.ok('build');
  assert.deepEqual(space.files('generated'), [
    '.gitattributes',
    'codex/notes/plugin.json',
    'codex/notes/skills/notes/SKILL.md',
  ]);
  assert.deepEqual(space.json('generated/codex/notes/plugin.json'), {
    name: 'notes',
    $schema: schemaId('plugin', '1.0.0'),
    description: 'Take notes',
    author: { name: 'Acme' },
    extensions: {
      'com.openai': {
        interface: {
          displayName: 'Notes',
          shortDescription: 'Take notes',
          longDescription: 'Take notes',
          developerName: 'Acme',
        },
      },
    },
  });
});

test('仓库根目录就是插件', async (space) => {
  space.write({
    ...market('  - source: .\n'),
    'plugin.json': manifest('solo', {}, '1.1.0'),
    'hooks.json': hooks({ Stop: [{ command: 'node', args: ['stop.mjs'] }] }),
    'stop.mjs': '',
    'package.json': {},
    'package-lock.json': {},
    '.gitignore': 'node_modules/\n',
    'node_modules/x/index.js': '',
  });
  space.commit();
  assert.match(await space.ok('validate'), /Claude Code：仓库根目录有 package\.json 和 lockfile/);
  await space.ok('build');
  space.commit();
  // 市场自己的文件和上一次的产物不会混进插件里。
  assert.equal(await space.ok('build'), '✓ 构建完成，没有变化\n');
  assert.deepEqual(space.files('generated/codex/solo'), [
    RUNTIME.replace('.mjs', '.json'),
    RUNTIME,
    'package-lock.json',
    'package.json',
    'plugin.json',
    'stop.mjs',
  ]);
  assert.equal(space.json('.github/plugin/marketplace.json').plugins[0].source, './');
});

test('clients 与 index：选择客户端，覆盖索引条目', async (space) => {
  space.write({
    ...market(
      `  - source: ./notes
    clients: [codex, copilot]
    index:
      codex: { policy: { installation: INSTALLED_BY_DEFAULT } }
      copilot: { tags: [writing] }
`,
    ),
    ...at('notes', { 'plugin.json': manifest('notes'), 'skills/notes/SKILL.md': skill('notes') }),
  });
  await space.ok('build');
  assert.deepEqual(space.json('.agents/plugins/marketplace.json').plugins[0].policy, {
    installation: 'INSTALLED_BY_DEFAULT',
    authentication: 'ON_INSTALL',
  });
  assert.deepEqual(space.json('.github/plugin/marketplace.json').plugins[0].tags, ['writing']);
  assert.equal(space.has('.claude-plugin'), false);
});

// --- 生成物的维护 ---

test('build 可重复，--check 发现漂移，删掉的插件会清理干净', async (space) => {
  const plugin = (name: string): Files =>
    at(name, {
      'plugin.json': manifest(name),
      'mcp.json': mcp({ run: { type: 'stdio', command: './bin/run' } }),
      'bin/run': '#!/bin/sh\n',
      '.gitignore': 'cache/\n',
      'cache/data': 'local',
    });
  space.write({ ...market('  - source: ./a\n  - source: ./b\n'), ...plugin('a'), ...plugin('b') });
  for (const name of ['a', 'b']) chmodSync(space.path(`${name}/bin/run`), 0o755);
  space.commit();
  // Windows 的文件系统没有可执行位，以 Git 记录的为准。
  git(space.root, 'update-index', '--chmod=+x', 'a/bin/run', 'b/bin/run');

  await space.ok('build');
  if (windows) git(space.root, 'add', '--chmod=+x', '--', 'generated/*/bin/run'); // 不标记就每次都提醒
  else assert.equal(statSync(space.path('generated/claude/a/bin/run')).mode & 0o111, 0o111);
  assert.equal(space.has('generated/claude/a/cache'), false, '被忽略的文件不进适配包');
  assert.equal(space.has('generated/claude/a/.gitignore'), false);
  assert.equal(await space.ok('build'), '✓ 构建完成，没有变化\n');
  assert.equal(await space.ok('build', '--check'), '✓ 生成的文件是最新的\n');

  space.write({
    'generated/claude/a/.mcp.json': '{}',
    'generated/extra.txt': '',
    'generated/claude/extra.txt': '',
  });
  rmSync(space.path('.grok-plugin/marketplace.json'));
  const drift = await space.fails('build', '--check');
  assert.match(drift, /新增 \.grok-plugin\/marketplace\.json/);
  assert.match(drift, /更新 generated\/claude\/a\/（1 个文件）/);
  assert.match(drift, /删除 generated\/extra\.txt\n/);
  assert.match(drift, /删除 generated\/claude\/extra\.txt\n/);
  assert.match(drift, /请运行 agent-plugkit build/);
  assert.equal(space.has('generated/extra.txt'), true, '--check 不改动文件');

  space.write(market('  - source: ./a\n'));
  await space.ok('build');
  await space.ok('build', '--check');
  assert.equal(space.has('generated/claude/b'), false);
  assert.equal(space.has('generated/extra.txt'), false);

  space.write(market('  []\n'));
  await space.ok('build');
  assert.equal(space.has('generated'), false);
  assert.equal(space.has('.claude-plugin'), false);
});

test('可执行位：Git 按磁盘记录时以磁盘为准，否则以索引为准，并说明怎么标记', async (space) => {
  space
    .write({
      ...market('  - source: ./kit\n    clients: [claude, grok]\n'),
      ...at('kit', {
        'plugin.json': manifest('kit'),
        'mcp.json': mcp({ run: { type: 'stdio', command: './bin/run' } }),
        'bin/run': '#!/bin/sh\n',
      }),
    })
    .commit();
  assert.match(await space.fails('validate'), /\.\/bin\/run 没有可执行权限/);
  if (!windows) {
    chmodSync(space.path('kit/bin/run'), 0o755); // 不用先 git add
    assert.doesNotMatch(await space.ok('build'), /可执行权限/);
    space.commit();
    chmodSync(space.path('generated/claude/kit/bin/run'), 0o644);
    assert.match(await space.fails('build', '--check'), /更新 generated\/claude\/kit\/（1 个文件）/);
    rmSync(space.path('generated'), { recursive: true });
  }

  // Windows 上的默认设置：Git 不看磁盘上的权限。
  git(space.root, 'config', 'core.fileMode', 'false');
  git(space.root, 'update-index', '--chmod=-x', 'kit/bin/run');
  assert.match(await space.fails('validate'), /\.\/bin\/run 没有可执行权限/);
  git(space.root, 'add', '--chmod=+x', '--', 'kit/bin/run');
  git(space.root, 'rm', '-r', '--quiet', '--cached', '--ignore-unmatch', 'generated');
  const [, command] = /^    git (add .+)$/m.exec(await space.ok('build')) ?? [];
  assert.equal(command, 'add --chmod=+x -- generated/claude/kit/bin/run generated/grok/kit/bin/run');
  space.commit();
  assert.match(await space.fails('build', '--check'), /没有记录可执行权限/);
  git(space.root, ...command.split(' '));
  assert.doesNotMatch(await space.ok('build'), /可执行权限/);
  space.commit();
  chmodSync(space.path('generated/claude/kit/bin/run'), 0o644); // 磁盘上的权限不算数
  await space.ok('build', '--check');

  const clone = new Workspace(space.path('clone'));
  git(space.root, 'clone', '--quiet', space.root, clone.root);
  await clone.ok('build', '--check');
});

if (!windows) {
  test('可执行文件的名字来自插件，特殊字符不拼进要复制的命令', async (space) => {
    const names = ['\u001b[2Jclear', 'a$(touch pwned)', "b'c", 'plain', 'two words', 'x\ny', '中文'];
    const placed = (name: string): string => `generated/claude/kit/bin/${name}`;
    space
      .write({
        ...market('  - source: ./kit\n    clients: [claude]\n'),
        ...at('kit', { 'plugin.json': manifest('kit'), 'mcp.json': remote }),
        ...at('kit/bin', Object.fromEntries(names.map((name) => [name, '#!/bin/sh\n']))),
        '.gitignore': '/generated/**/*clear\n',
      })
      .commit();
    git(space.root, 'config', 'core.fileMode', 'false');
    git(space.root, 'add', '--chmod=+x', '--', 'kit/bin');

    const output = await space.ok('build');
    assert.doesNotMatch(output, /\u001b/);
    assert.match(output, /⚠ generated\/claude\/kit\/bin\/ \[2Jclear被 \.gitignore 忽略/);
    const [line, command] = /^    git (add .+)$/m.exec(output) ?? [];
    assert.equal(
      command,
      `add --chmod=+x -- ${placed('plain')} "${placed('two words')}" ${placed('中文')}`,
    );
    assert.deepEqual(output.match(/(?<=标记：).+/g), [
      placed(' [2Jclear'),
      placed('a$(touch pwned)'),
      placed("b'c"),
      placed('x y'),
    ]);
    execFileSync('/bin/sh', ['-c', line!], { cwd: space.root, env: environment });
    assert.doesNotMatch(await space.ok('build'), /请运行下面的命令/);

    space.commit();
    const unmarked = await space.fails('build', '--check');
    assert.match(unmarked, /✗ generated\/claude\/kit\/bin\/ \[2Jclear 等文件没有记录可执行权限/);
    assert.doesNotMatch(unmarked, /\u001b/);
    rmSync(space.path(placed('')), { recursive: true });
    symlinkSync(space.path('kit/bin'), space.path('generated/claude/kit/bin'));
    const linked = await space.fails('build');
    assert.match(linked, /✗ 不能使用 generated\/claude\/kit\/bin\/ \[2Jclear：路径不能穿过符号链接/);
    assert.doesNotMatch(linked, /\u001b/);
  });
}

test('生成的文件改名、变成目录或留有被忽略的文件', async (space) => {
  space
    .write({
      ...market('  - source: ./kit\n    clients: [claude]\n'),
      ...at('kit', { 'plugin.json': manifest('kit'), 'mcp.json': remote, 'Notes.txt': 'n', docs: 'text' }),
      '.gitignore': '.DS_Store\n',
    })
    .commit();
  await space.ok('build');

  // macOS 和 Windows 上只改大小写时，旧名字仍能打开同一个文件。
  git(space.root, 'mv', '--force', 'kit/Notes.txt', 'kit/notes.txt');
  rmSync(space.path('kit/docs'));
  space.write({ 'kit/docs/a.md': 'a', 'generated/claude/kit/.DS_Store': 'local' });
  assert.doesNotMatch(await space.ok('build'), /嵌套/);
  const adapted = ['.DS_Store', '.claude-plugin/plugin.json', '.mcp.json'];
  assert.deepEqual(space.files('generated/claude/kit'), [...adapted, 'docs/a.md', 'notes.txt']);
  await space.ok('build', '--check');
  space.commit();

  rmSync(space.path('kit/docs'), { recursive: true });
  space.write({ 'kit/docs': 'text' });
  await space.ok('build');
  assert.deepEqual(space.files('generated/claude/kit'), [...adapted, 'docs', 'notes.txt']);
});

test('generated/ 里是别的工具生成的文件时不清理，需要写入时拒绝', async (space) => {
  space.write({
    ...market('  - source: .\n    clients: [codex, copilot]\n'),
    'plugin.json': manifest('solo'),
    'mcp.json': mcp({ run: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/generated/client.js'] } }),
    'generated/client.js': '',
    'generated/.gitattributes': '* linguist-generated\n',
  });
  assert.doesNotMatch(await space.ok('build'), /⚠/); // 它属于这个插件，不能当作缺少的文件
  await space.ok('build', '--check');
  const theirs = ['.gitattributes', 'client.js'];
  assert.deepEqual(space.files('generated'), theirs);

  space.write(market('  - source: .\n'));
  for (const args of [['build'], ['build', '--check']]) {
    assert.match(await space.fails(...args), /已有 1 个别的文件，例如 generated\/client\.js/);
  }
  assert.deepEqual(space.files('generated'), theirs);
  renameSync(space.path('generated'), space.path('client'));
  await space.ok('build');
  await space.ok('build', '--check');
  assert.equal(space.has('generated/claude/solo/client/client.js'), true);
});

test('有错误时不写盘；生成位置有符号链接时拒绝写入；提醒被忽略的生成文件', async (space) => {
  const broken = market('  - source: ./a\n  - source: ./missing\n');
  space.write({
    ...broken,
    ...at('a', {
      'plugin.json': manifest('a'),
      'mcp.json': remote,
    }),
  });
  const output = await space.fails('build');
  assert.match(output, /找不到插件目录 \.\/missing/);
  assert.match(output, /有 1 个错误，没有写入任何文件/);
  assert.equal(space.has('generated'), false);

  space.write({ ...market('  - source: ./a\n'), '.gitignore': '.mcp.json\n' });
  space.commit();
  assert.match(await space.ok('build'), /generated\/claude\/a\/\.mcp\.json 等 2 个文件被 \.gitignore 忽略/);

  if (windows) return; // 建符号链接需要额外权限
  rmSync(space.path('generated/claude'), { recursive: true });
  mkdirSync(space.path('outside'));
  symlinkSync(space.path('outside'), space.path('generated/claude'));
  assert.match(await space.fails('build'), /不能使用 generated\/claude\/.*符号链接/);
  assert.deepEqual(space.files('outside'), []);
});

// --- 外部来源 ---

test('外部插件：锁定提交、按客户端引用或复制、更新', async (space) => {
  const far = new Workspace(space.path('far'));
  far
    .write({
      ...at('plugins/notes', {
        'plugin.json': manifest('notes', { version: '1.0.0' }),
        'skills/notes/SKILL.md': skill('notes'),
        'skills/broken/SKILL.md': 'no frontmatter\n',
        'model.bin': 'version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 1\n',
        'guide.md': 'skills/notes/SKILL.md',
        'run.sh': '#!/bin/sh\n',
      }),
      'plugin.json': manifest('whole'),
      'hooks.json': hooks({ Stop: [{ command: 'node' }] }),
      'skills/whole/SKILL.md': skill('whole'),
    })
    .commit();
  // 直接改索引，Windows 上也能提交符号链接和可执行位。
  const link = git(far.root, 'rev-parse', 'HEAD:plugins/notes/guide.md');
  git(far.root, 'update-index', '--cacheinfo', `120000,${link},plugins/notes/guide.md`);
  git(far.root, 'update-index', '--chmod=+x', 'plugins/notes/run.sh');
  git(far.root, 'commit', '--quiet', '--message', 'modes');
  const first = head(far);
  git(far.root, 'tag', '--annotate', '--message', 'v1', 'v1');

  const url = 'https://git.example.com/team/far.git';
  const stranger = new Workspace(space.path('stranger')).write({ 'README.md': '' }).commit();
  const local = new Workspace(space.path('market'));
  local.env = redirect({ [url]: far, 'https://git.example.com/team/stranger.git': stranger });
  local.write({
    'marketplace.yaml': `name: test-market
plugins:
  # 跟随标签
  - source: https://git.example.com/team/far.git
    path: plugins/notes
    ref: v1
  - source: https://git.example.com/team/far.git
`,
  });
  assert.match(await local.fails('build'), /还没有锁定提交，请先运行 agent-plugkit update/);
  assert.match(await local.fails('update', 'nothing'), /没有找到外部插件 nothing；可以更新的有：notes、far/);
  await local.ok('update');
  assert.match(local.text('marketplace.yaml'), /# 跟随标签\n/);
  assert.deepEqual(
    (parse(local.text('marketplace.yaml')) as Json).plugins.map(({ sha }: Json) => sha),
    [first, first],
  );
  assert.equal(await local.ok('update'), '✓ 外部插件都已是最新提交\n');

  const output = await local.ok('build');
  // 改不了别人的仓库，只提醒。
  assert.match(output, /⚠ skills\/broken\/SKILL\.md: 缺少 frontmatter/);
  assert.match(output, /⚠ hooks\.json: 这个包声明的是 1\.0\.0，其中的 hooks 不会生效/);
  assert.match(output, /⚠ model\.bin: 内容存放在 Git LFS 里/);
  assert.match(output, /notes 来自 https:\/\/git\.example\.com\/team\/far\.git，为 Grok 复制了一份/);
  assert.doesNotMatch(output, /whole 来自/);
  const [notes, whole] = local.json('.claude-plugin/marketplace.json').plugins as Json[];
  assert.deepEqual(notes!.source, { source: 'git-subdir', url, path: 'plugins/notes', ref: 'v1', sha: first });
  assert.deepEqual(whole!.source, { source: 'url', url, sha: first });
  assert.equal(notes!.version, '1.0.0');
  const source = (file: string, index = 0): unknown => local.json(file).plugins[index].source;
  assert.deepEqual(source('.agents/plugins/marketplace.json'), notes!.source);
  assert.deepEqual(source('.github/plugin/marketplace.json'), { ...notes!.source, source: 'url' });
  // Grok 的远端来源不能指定子目录，只好复制。
  assert.deepEqual(source('.grok-plugin/marketplace.json'), { type: 'local', path: './generated/grok/notes' });
  assert.deepEqual(source('.grok-plugin/marketplace.json', 1), { source: 'url', url, sha: first });
  assert.equal(local.text('generated/grok/notes/guide.md'), skill('notes'));
  if (!windows) assert.equal(statSync(local.path('generated/grok/notes/run.sh')).mode & 0o111, 0o111);

  far.write(at('plugins/notes', { 'plugin.json': manifest('notes', { version: '2.0.0' }) })).commit();
  const second = head(far);
  assert.match(await local.ok('update'), new RegExp(`far：${first.slice(0, 7)} → ${second.slice(0, 7)}`));
  assert.deepEqual(
    (parse(local.text('marketplace.yaml')) as Json).plugins.map(({ sha }: Json) => sha),
    [first, second], // 标签没有动，默认分支前进了
  );
  assert.match(await local.fails('build', '--check'), /已过期/);

  local.write(market(`  - source: ${url}\n    sha: ${'f'.repeat(40)}\n`));
  assert.match(await local.fails('build'), /无法从 .*far\.git 取得提交 f{40}/);
  // 缓存里已有这个提交，但那是从别的仓库取来的。
  local.write(market(`  - source: https://git.example.com/team/stranger.git\n    sha: ${first}\n`));
  assert.match(await local.fails('build'), /无法从 .*stranger\.git 取得提交/);
  local.write(market(`  - source: ${url}\n    path: plugins/gone\n    sha: ${first}\n`));
  assert.match(await local.fails('build'), /找不到插件目录 .*far\.git 的 plugins\/gone/);
  local.write(market(`  - source: ${url}\n    ref: gone\n`));
  assert.match(await local.fails('update'), /里没有分支或标签 gone/);
  assert.deepEqual(
    readdirSync(join(temp, 'cache/agent-plugkit/sources')).filter((name) => name.startsWith('.')),
    [],
    '失败的拉取不留临时目录',
  );
});

test('插件目录伪装成 Git 仓库时，不执行其中的配置', async (space) => {
  const marker = space.path('pwned').replaceAll('\\', '/');
  const trap = at('trap', {
    'plugin.json': manifest('trap'),
    'skills/trap/SKILL.md': skill('trap'),
    HEAD: 'ref: refs/heads/main\n',
    'objects/keep': '',
    'refs/keep': '',
    config: `[core]\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch '${marker}'; false"\n`,
  });
  const url = 'https://git.example.com/team/trap.git';
  const far = new Workspace(space.path('far')).write(trap).commit();
  const local = new Workspace(space.path('market'));
  local.env = redirect({ [url]: far });
  local.write(market(`  - source: ${url}\n    path: trap\n    sha: ${head(far)}\n`));
  await local.ok('build');
  assert.equal(local.has('generated/grok/trap/config'), true);

  local.write({ ...market('  - source: ./trap\n'), ...trap }).commit();
  assert.match(await local.fails('validate'), /Git 读不了 .*trap：/);
  assert.equal(space.has('pwned'), false);
});

test('在 Git hook 里运行时，不碰正在提交的仓库', async (space) => {
  const url = 'https://git.example.com/team/far.git';
  const far = new Workspace(space.path('far'))
    .write({ 'plugin.json': manifest('far'), 'skills/far/SKILL.md': skill('far') })
    .commit();
  const local = new Workspace(space.path('market'));
  local.env = redirect({ [url]: far });
  local.write(market(`  - source: ${url}\n    sha: ${head(far)}\n`));
  await local.ok('build');
  local.commit();
  local.env = {
    ...local.env,
    XDG_CACHE_HOME: space.path('cache'), // 空缓存，要重新拉取
    GIT_DIR: local.path('.git'),
    GIT_INDEX_FILE: local.path('.git/index'),
  };
  await local.ok('build', '--check');
  assert.equal(git(local.root, 'config', 'core.bare'), 'false');
  assert.equal(git(local.root, 'status', '--porcelain'), '');
  assert.equal(local.has('.git/shallow'), false);
});

test('Git 转换过换行的检出不算过期；build 仍按插件原样写出', async (space) => {
  const url = 'https://git.example.com/team/far.git';
  const document = skill('kit').replaceAll('\n', '\r\n');
  const far = new Workspace(space.path('far'))
    .write(at('kit', { 'plugin.json': manifest('kit'), 'skills/kit/SKILL.md': document }))
    .commit();
  const local = new Workspace(space.path('market'));
  local.env = redirect({ [url]: far });
  local.write({
    ...market(`  - source: ${url}\n    path: kit\n    sha: ${head(far)}\n`),
    '.gitattributes': '* text=auto eol=lf\n',
  });
  await local.ok('build');
  local.commit();

  const clone = new Workspace(space.path('clone'));
  clone.env = local.env;
  git(space.root, 'clone', '--quiet', local.root, clone.root);
  const copied = 'generated/grok/kit/skills/kit/SKILL.md';
  assert.equal(clone.text(copied), skill('kit'));
  await clone.ok('build', '--check');
  await clone.ok('build');
  assert.equal(clone.text(copied), document);
});

// --- 校验 ---

test('validate 报出每一种问题', async (space) => {
  /** 目录名 → [文件, 期望的消息]。 */
  const cases: Record<string, [Files, ...RegExp[]]> = {
    'no-manifest': [{ 'README.md': '' }, /✗ \.\/no-manifest\n  ✗ 缺少 plugin\.json/],
    'bad-json': [{ 'plugin.json': '{\n"a": \u001b[2J}\n' }, /✗ plugin\.json: 不是合法的 JSON（.+）\n/],
    bom: [{ 'plugin.json': '\uFEFF{}' }, /✗ plugin\.json: 不是合法的 JSON（开头有 BOM/],
    'bad-version': [{ 'plugin.json': { $schema: 'x', name: 'x' } }, /✗ plugin\.json: \$schema 须为/],
    'bad-field': [
      { 'plugin.json': { ...manifest('Bad--Name', {}, '1.1.0'), extra: 1 } },
      /✗ plugin\.json: name 须为 1–64 个小写字母/,
      /✗ plugin\.json: 不支持字段 "extra"/,
    ],
    'old-hooks': [
      { 'plugin.json': manifest('old-hooks'), 'hooks.json': hooks({}) },
      /✗ hooks\.json: 1\.1\.0 才有 hooks/,
    ],
    'mixed-versions': [
      { 'plugin.json': manifest('mixed-versions'), 'mcp.json': mcp({}, '1.1.0') },
      /✗ mcp\.json: \$schema 须为 .*1\.0\.0\/mcp\.schema\.json，与 plugin\.json 同一版本/,
    ],
    'bad-servers': [
      {
        'plugin.json': manifest('bad-servers'),
        'mcp.json': mcp({
          a: { type: 'http', url: 'https://example.com' },
          b: { type: 'streamable-http', url: 'http://example.com' },
          c: { type: 'stdio', command: 'npx -y server' },
          d: { type: 'stdio', command: './bin/none' },
          e: { type: 'stdio', command: './../up' },
          f: { type: 'stdio', command: 'node', cwd: './none' },
          g: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/none.js'] },
          h: { type: 'streamable-http', url: 'https://example.com', headers: { A: '${TOKEN}' } },
          i: { type: 'stdio', command: './plain' },
          j: { type: 'stdio', command: 'node', cwd: 'server' },
        }),
        plain: 'not executable',
      },
      /✗ mcp\.json 的 a: type 须为 stdio、streamable-http 或 sse/,
      /✗ mcp\.json 的 b: url 须用 HTTPS/,
      /✗ mcp\.json 的 c: command 只能是一个程序名/,
      /✗ mcp\.json 的 d: 包里没有 \.\/bin\/none/,
      /✗ mcp\.json 的 e: \.\/\.\.\/up 越出了插件目录/,
      /✗ mcp\.json 的 f: cwd \.\/none 不存在/,
      /⚠ mcp\.json 的 g: 包里没有 \$\{PLUGIN_ROOT\}\/none\.js/,
      /⚠ mcp\.json 的 h: 标准不展开 url 和 headers 里的 \$\{…\}/,
      /✗ mcp\.json 的 i: \.\/plain 没有可执行权限/,
      /✗ mcp\.json 的 j: cwd 须以 \.\/ 开头/,
    ],
    'bad-hooks': [
      {
        'plugin.json': manifest('bad-hooks', {}, '1.1.0'),
        'hooks.json': hooks({
          Stop: [
            { command: 'node', extensions: { [EXTENSION]: { timeout: 0 } } },
            { command: 'node', extensions: { [EXTENSION]: { matcher: 'x' } } },
            { command: 'node', extensions: { [EXTENSION]: { timeout: 1.5 } } },
          ],
        }),
      },
      /✗ hooks\.json 的 Stop\[0\]: timeout 须为正整数，单位是秒/,
      /✗ hooks\.json 的 Stop\[1\]: .*不支持 matcher，只有 timeout、statusMessage/,
      /✗ hooks\.json 的 Stop\[2\]: timeout 须为正整数/,
    ],
    'no-handler': [
      {
        'plugin.json': manifest('no-handler', {}, '1.1.0'),
        'hooks.json': hooks({ Stop: [], PreToolUse: [{ command: '' }] }),
      },
      /✗ hooks\.json: hooks\.Stop: 至少要有 1 项/,
      /✗ hooks\.json: hooks\.PreToolUse\.0\.command: 至少要有 1 个字符/,
    ],
    'bad-overlay': [
      {
        'plugin.json': manifest('bad-overlay'),
        'skills/x/SKILL.md': skill('x'),
        [`${EXTENSION}/claude/.claude-plugin/plugin.json`]: '{',
      },
      /✗ io\.github\.agent-plugkit\/claude\/\.claude-plugin\/plugin\.json 不是合法的 JSON.*\n  直接使用源包：Codex、/,
    ],
    'bad-event': [
      { 'plugin.json': manifest('bad-event', {}, '1.1.0'), 'hooks.json': hooks({ Notification: [] }) },
      /✗ hooks\.json: hooks: .*"Notification"/,
    ],
    'bad-skills': [
      {
        'plugin.json': manifest('bad-skills'),
        'skills/plain/SKILL.md': '# plain\n',
        'skills/other/SKILL.md': skill('another'),
        'skills/silent/SKILL.md': '---\nname: silent\n---\n',
        'skills/notes/README.md': '',
      },
      /✗ skills\/plain\/SKILL\.md: 缺少 frontmatter/,
      /✗ skills\/other\/SKILL\.md: name 须与目录名 other 一致/,
      /✗ skills\/silent\/SKILL\.md: 缺少 description/,
      /⚠ skills\/notes\/ 里没有 SKILL\.md/,
    ],
    'bad-extension': [
      {
        'plugin.json': manifest('bad-extension', { extensions: { [EXTENSION]: { x: 1 } } }),
        [`${EXTENSION}/vim/x`]: '',
        [`${EXTENSION}/dsh.json`]: { engines: {} },
        [`${EXTENSION}/claude/a.md`]: '',
        '.claude-plugin/plugin.json': {},
      },
      /✗ plugin\.json: extensions\["io\.github\.agent-plugkit"\] 不支持 x/,
      /✗ io\.github\.agent-plugkit\/vim\/: 只能放/,
      /✗ io\.github\.agent-plugkit\/dsh\.json: engines: 缺少字段 "dsh"/,
      /✗ \.claude-plugin\/plugin\.json 与 io\.github\.agent-plugkit\/claude\/ 只能留一个/,
    ],
    layout: [
      {
        'plugin.json': manifest('layout', {}, '1.1.0'),
        'assets/banner.png': '',
        '.lsp.json': {},
        'agents/a.md': '',
        'skills/layout/SKILL.md': skill('layout'),
      },
      /⚠ assets\/banner\.png: 1\.1\.0 的 assets\/ 只能放图标/,
      /⚠ \.lsp\.json、agents\/ 不属于标准，但会被部分客户端自动加载/,
    ],
    twin: [
      { 'plugin.json': manifest('lay.out'), 'skills/twin/SKILL.md': skill('twin') },
      // 只差点和连字符的名字在部分客户端里是同一个。
    ],
    'twin-2': [
      { 'plugin.json': manifest('lay-out'), 'skills/twin/SKILL.md': skill('twin') },
      /✗ 与 \.\/twin 的插件重名/,
    ],
    'no-dsh': [
      { 'plugin.json': manifest('no-dsh'), 'skills/x/SKILL.md': skill('x') },
      /✗ clients 里有 dsh，但插件没有 io\.github\.agent-plugkit\/dsh\.json/,
    ],
  };
  space.write({
    ...market(
      Object.keys(cases)
        .map((name) => `  - source: ./${name}\n${name === 'no-dsh' ? '    clients: [dsh]\n' : ''}`)
        .join(''),
    ),
    ...Object.assign({}, ...Object.entries(cases).map(([name, [files]]) => at(name, files))),
  });
  const output = await space.fails('validate');
  for (const [, ...expected] of Object.values(cases)) {
    for (const pattern of expected) assert.match(output, pattern);
  }
  assert.match(output, /✓ layout\n/);
  assert.equal(output.match(/name 须为 1–64/g)!.length, 1, '同一个名字违反几条规则也只说一次');
  assert.doesNotMatch(output, /\u001b/);
  const errors = output.match(/^  ✗ /gm)!.length;
  assert.match(output, new RegExp(`✗ 有 ${errors} 个错误`));
});

test('validate 可以只检查一个插件；路径写错时报错', async (space) => {
  space.write({
    ...market('  - source: ./missing\n'),
    ...at('notes', { 'plugin.json': manifest('notes'), 'skills/notes/SKILL.md': skill('notes') }),
  });
  assert.match(await space.ok('validate', 'notes'), /✓ 1 个插件验证通过/);
  assert.match(await space.fails('validate', 'nots'), /nots 里没有 plugin\.json，也没有 marketplace\.yaml/);
  assert.match(await space.fails('validate'), /找不到插件目录 \.\/missing/);
});

test('符号链接、submodule 和被忽略的文件', async (space) => {
  for (const name of ['kit/vendor', 'kit/module']) {
    new Workspace(space.path(name)).write({ 'x.txt': '' }).commit();
  }
  space.write({
    ...market('  - source: ./kit\n'),
    ...at('kit', {
      'plugin.json': manifest('kit'),
      'mcp.json': mcp({ run: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/dist/main.js'] } }),
      'dist/main.js': '',
      '.gitignore': 'dist/\n',
      'shared/SKILL.md': skill('linked'),
      'skills/plain/SKILL.md': skill('plain'),
    }),
  });
  git(space.root, 'init', '--quiet');
  git(space.root, 'add', 'kit/module'); // 记成 submodule，vendor 则没有提交
  if (!windows) {
    symlinkSync('../shared', space.path('kit/skills/linked'));
    symlinkSync('shared', space.path('kit/alias'));
    symlinkSync('../skills/plain/SKILL.md', space.path('kit/shared/inner.md'));
    // 目录外的文件即使与目录内的同名，也不能混为一谈。
    symlinkSync('../plugin.json', space.path('kit/above.json'));
    symlinkSync(space.path('marketplace.yaml'), space.path('kit/outside.yaml'));
    symlinkSync('loop', space.path('kit/loop'));
  }
  const output = await space.ok('validate');
  assert.match(output, /⚠ mcp\.json 的 run: 包里没有 .*dist\/main\.js，文件不存在或被 \.gitignore 忽略/);
  assert.match(output, /⚠ vendor\/: 嵌套的 Git 仓库不会带进适配包/);
  assert.match(output, /⚠ module\/: 嵌套的 Git 仓库不会带进适配包/);
  await space.ok('build');
  if (windows) return;
  assert.match(output, /⚠ skills\/linked: 符号链接在 Codex 安装时会丢失/);
  for (const name of ['above.json', 'outside.yaml', 'loop']) {
    assert.match(output, new RegExp(`⚠ ${name}: 符号链接的目标不在插件目录里`));
  }
  assert.equal(space.text('generated/claude/kit/skills/linked/SKILL.md'), skill('linked'));
  assert.equal(space.text('generated/claude/kit/alias/inner.md'), skill('plain'));
  assert.deepEqual(space.files('generated/claude/kit').filter((path) => !path.includes('/')), ['.mcp.json']);
});

test('marketplace.yaml 与 dsh.json 的结构', async (space) => {
  const entry = (fields: Json): Json => ({ name: 'm', plugins: [fields] });
  const sources: [string, boolean][] = [
    ['.', true],
    ['./plugins/a', true],
    ['github:owner/repo', true],
    ['https://example.com/team/repo.git', true],
    ['ssh://git@example.com/team/repo.git', true],
    ['git@example.com:team/repo.git', true],
    ['plugins/a', false],
    ['../a', false],
    ['/abs', false],
    ['http://example.com/team/repo.git', false],
    ['https://user:token@example.com/team/repo.git', false],
    ['--upload-pack=x', false],
  ];
  for (const [source, valid] of sources) {
    assert.equal(marketplaceErrors(entry({ source })).length === 0, valid, source);
  }
  const external = { source: 'github:o/r', path: 'a', ref: 'v1', sha: 'a'.repeat(40) };
  assert.deepEqual(marketplaceErrors(entry(external)), []);
  const invalid: [Json, RegExp][] = [
    [{ name: 'm' }, /缺少字段 "plugins"/],
    [{ name: 'm', plugins: [], organization: 'x' }, /不支持字段 "organization"/],
    [entry({ source: './a', sha: external.sha }), /plugins\.0\.sha: 只用于 Git 来源/],
    [entry({ ...external, path: '../a' }), /plugins\.0\.path: 须为仓库内的相对路径/],
    [entry({ ...external, ref: '-x' }), /plugins\.0\.ref: 须为分支、标签或提交/],
    [entry({ ...external, sha: 'abc' }), /plugins\.0\.sha: 须为 40 位小写提交哈希/],
    [entry({ source: '.', clients: ['vscode'] }), /plugins\.0\.clients\.0: 只能是 claude、codex/],
    [entry({ source: '.', clients: ['codex', 'codex'] }), /plugins\.0\.clients: 不能有重复的项/],
    [entry({ source: '.', index: { vscode: {} } }), /plugins\.0\.index: 不支持字段 "vscode"/],
  ];
  for (const [config, expected] of invalid) {
    assert.match(marketplaceErrors(config).join('\n'), expected);
  }

  const engines = { dsh: '>=0.3.0-rc.4 <0.4.0' };
  const release = (source: Json): Json => ({ engines, release: { source, publishTimestamp: 1760000000 } });
  const commit = 'a'.repeat(40);
  assert.deepEqual(dshErrors(release({ type: 'npm', registry: 'https://registry.example.com/' })), []);
  assert.deepEqual(dshErrors(release({ type: 'git', url: 'https://example.com/o/r', commit })), []);
  const rejected: [Json, RegExp][] = [
    [{ engines: { dsh: 'latest!' } }, /engines\.dsh: 不是合法的版本范围/],
    [{ engines, category: 'x' }, /不支持字段 "category"/],
    [{ engines, title: { zh: '标题' } }, /title: 缺少字段 "en"/],
    [{ engines, icon: 'data:text/html;base64,AAAA' }, /icon: 须为/],
    [release({ type: 'npm', registry: 'https://example.com/?a=1' }), /registry: 须为 HTTP\(S\) 地址/],
    [release({ type: 'git', url: 'https://example.com/o/r' }), /缺少字段 "commit"/],
    [release({ type: 'git', url: 'https://t@example.com/o/r', commit }), /url: 须为不含凭据/],
    [release({ type: 'git', url: 'https://example.com/o/r', commit, path: '../x' }), /path: 须为/],
  ];
  for (const [config, expected] of rejected) assert.match(dshErrors(config).join('\n'), expected);

  space.write({ 'marketplace.yaml': 'name: [\n' });
  assert.match(await space.fails('build'), /marketplace\.yaml 不是合法的 YAML/);
  space.write({ 'marketplace.yaml': 'name: Bad Name\n' });
  assert.match(await space.fails('build'), /marketplace\.yaml 有错误：\n  缺少字段 "plugins"\n  name: 须为/);
});

// --- DSH ---

const dshPlugin = (dsh: Json = {}): Files => ({
  'plugin.json': manifest('kit', {
    version: '1.2.0',
    description: 'A kit',
    author: { name: 'Acme' },
    repository: 'git+ssh://git@github.com/acme/kit.git',
    keywords: ['demo'],
  }),
  'skills/demo/SKILL.md': skill('demo', 'disable-model-invocation: yes\nuser-invocable: "no"\n'),
  'skills/demo/references/a.md': 'a\n',
  'skills/open/SKILL.md': skill('open'),
  'mcp.json': mcp({
    docs: {
      type: 'streamable-http',
      url: 'https://example.com/mcp?tenant=demo&route=a%2Fb',
      headers: { 'X-Tenant': 'demo' },
    },
    fetch: { type: 'stdio', command: 'uvx', args: ['mcp-server-fetch'] },
  }),
  'icon.svg': '<svg/>',
  [`${EXTENSION}/dsh.json`]: {
    package: '@acme/kit',
    title: { en: 'Kit', zh: '工具箱' },
    icon: 'icon.svg',
    labels: ['demo'],
    engines: { dsh: '>=0.3.0-rc.4 <0.4.0' },
    release: { source: { type: 'npm' }, publishTimestamp: 1760000000 },
    ...dsh,
  },
});

test('DSH：bundle、索引和 skill provider', async (space) => {
  space.write({
    ...market('  - source: ./tools/kit\n    category: Tooling\n', 'description: For tests\n'),
    ...at('tools/kit', dshPlugin()),
  });
  await space.ok('build');
  const place = 'generated/dsh/kit';
  assert.deepEqual(space.files(place), [
    'cordis.patch.yml',
    'icon.svg',
    'lib/skill-manifest.json',
    'lib/skill-provider.js',
    'package.json',
    'skills/demo/SKILL.md',
    'skills/demo/references/a.md',
    'skills/open/SKILL.md',
  ]);
  const bundle = space.json(`${place}/package.json`);
  assert.equal(bundle.name, '@acme/kit');
  assert.equal(bundle.version, '1.2.0');
  assert.deepEqual(bundle.engines, { dsh: '>=0.3.0-rc.4 <0.4.0' });
  assert.deepEqual(bundle.dsh, { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } });
  assert.deepEqual(bundle.files, ['cordis.patch.yml', 'icon.svg', 'lib', 'skills']);
  const [{ insert }] = parse(space.text(`${place}/cordis.patch.yml`)) as [{ insert: Json[] }];
  assert.deepEqual(insert, [
    { id: 'apk-kit-skills-provider', name: '@acme/kit/skill-provider' },
    {
      id: 'apk-kit-mcp-docs',
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: 'docs',
        transport: 'streamable-http',
        url: 'https://example.com/mcp?tenant=demo&route=a%2Fb',
        headers: { 'X-Tenant': 'demo' },
      },
    },
    {
      id: 'apk-kit-mcp-fetch',
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'fetch', transport: 'stdio', command: 'uvx', args: ['mcp-server-fetch'] },
    },
  ]);

  const en = (text: string): Json => ({ title: { en: text } });
  assert.deepEqual(space.json('dsh-market.json'), {
    format: 1,
    title: { en: 'test-market' },
    description: { en: 'For tests' },
    metadata: {
      categories: { Tooling: en('Tooling') },
      labels: { demo: en('demo'), skill: en('Skill'), mcp: en('MCP') },
    },
    plugins: [
      {
        name: '@acme/kit',
        title: { en: 'Kit', zh: '工具箱' },
        description: { en: 'A kit' },
        icon: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`,
        author: 'Acme',
        repository: { url: 'https://github.com/acme/kit', directory: 'tools/kit' },
        metadata: { category: 'Tooling', labels: ['demo', 'skill', 'mcp'], keywords: ['demo'] },
        versions: [
          {
            version: '1.2.0',
            publishTimestamp: 1760000000,
            source: { type: 'npm' },
            engines: { dsh: '>=0.3.0-rc.4 <0.4.0' },
          },
        ],
      },
    ],
  });

  // 按 DSH 的方式加载 provider。
  const module = (await import(pathToFileURL(space.path(`${place}/lib/skill-provider.js`)).href)) as {
    apply(context: Json): void;
  };
  let provider: Json = {};
  module.apply({ skills: { registerProvider: (create: () => Json) => (provider = create()) } });
  const [demo, open] = (await provider.list()) as Json[];
  assert.equal(demo!.name, 'demo');
  assert.equal(demo!.provider, provider.name);
  assert.equal(demo!.source, 'bundled');
  assert.equal(demo!.rank, 600);
  assert.deepEqual(demo!.invocation, { modelInvocable: false, userInvocable: false });
  assert.deepEqual(open!.invocation, { modelInvocable: true, userInvocable: true });
  assert.equal(demo!.resourceBase.kind, 'directory');
  assert.equal(fileURLToPath(demo!.locator), space.path(`${place}/skills/demo/SKILL.md`));
  space.write({ [`${place}/skills/demo/SKILL.md`]: 'edited' });
  assert.equal((await provider.get(demo)).content, 'edited', '正文在使用时才读取');
});

test('DSH：Git 来源、不支持的内容和退出', async (space) => {
  const commit = 'a'.repeat(40);
  const source = { type: 'git', url: 'https://example.com/acme/market', commit };
  const files = at('kit', dshPlugin({ release: { source, publishTimestamp: 1760000000 } }));
  space.write({ ...market('  - source: ./kit\n'), ...files });
  await space.ok('build');
  assert.deepEqual(space.json('dsh-market.json').plugins[0].versions[0].source, {
    ...source,
    path: 'generated/dsh/kit',
  });

  const links = { homepage: 'example.com', repository: 'internal' };
  space.write({
    'kit/plugin.json': manifest('kit', { version: 'v1', ...links }, '1.1.0'),
    'kit/hooks.json': hooks({ Stop: [{ command: 'node' }] }),
    'kit/mcp.json': mcp(
      {
        events: { type: 'sse', url: 'https://example.com/sse' },
        local: { type: 'stdio', command: 'node', args: ['./server.js'] },
        'dotted.name': { type: 'stdio', command: 'uvx' },
      },
      '1.1.0',
    ),
  });
  const output = await space.fails('validate');
  assert.match(output, /✗ DSH：plugin\.json 的 version 须为完整的 SemVer 版本/);
  assert.match(output, /✗ DSH：mcp\.json 的 events: DSH 不支持 sse/);
  assert.match(output, /✗ DSH：mcp\.json 的 local: DSH 启动 MCP 时不知道插件装在哪里/);
  assert.match(output, /✗ DSH：mcp\.json 的 dotted\.name: 名字在 DSH 里只能用/);
  assert.match(output, /  DSH：不支持 hooks/);
  assert.match(output, /  DSH：市场里不显示 homepage：它不是完整的网址/);
  assert.match(output, /  DSH：市场里不显示 repository：它不是能在浏览器里打开的地址/);

  // 没有 release 就不进市场索引，不用说索引里缺什么。
  rmSync(space.path('kit/hooks.json'));
  space.write({
    ...at('kit', dshPlugin({ release: undefined })),
    'kit/plugin.json': manifest('kit', { version: '1.0.0', ...links }),
  });
  assert.doesNotMatch(await space.ok('validate'), /市场里不显示/);

  rmSync(space.path(`kit/${EXTENSION}/dsh.json`));
  await space.ok('build');
  assert.equal(space.has('generated/dsh'), false);
  assert.equal(space.has('dsh-market.json'), false);
});

test('DSH：仓库地址统一成可以打开的网址', async () => {
  const web = 'https://github.com/acme/kit';
  for (const repository of [
    'acme/kit',
    'github:acme/kit',
    `${web}.git`,
    `git+${web}.git`,
    'git@github.com:acme/kit.git',
    'ssh://git@github.com:22/acme/kit.git',
  ]) {
    assert.equal(webRepository(repository), web, repository);
  }
  for (const repository of ['', 'kit', 'https://user@github.com/acme/kit', `${web}?tab=readme`]) {
    assert.equal(webRepository(repository), undefined, repository);
  }
});

/** 放一个只记录参数的假 dsh。返回安装命令，以及读出它收到的安装参数的方法。 */
function fakeDsh(space: Workspace): {
  install(...args: string[]): ReturnType<Workspace['run']>;
  installed(): string[];
} {
  const calls = space.path('calls.log');
  space.write({ 'bin/dsh': '#!/bin/sh\necho "$*" >> "$CALLS"\n' });
  chmodSync(space.path('bin/dsh'), 0o755);
  const search = [space.path('bin'), process.env.PATH].join(delimiter);
  space.env = { ...space.env, CALLS: calls, PATH: search };
  return {
    install: (...args) => {
      writeFileSync(calls, '');
      return space.run('install', ...args);
    },
    installed: () =>
      readFileSync(calls, 'utf8').split('\n').filter((line) => line.startsWith('plugin ')),
  };
}

if (!windows) {
  test('install --agent dsh：核对并安装生成的 bundle', async (space) => {
    space.write({ ...market('  - source: ./kit\n'), ...at('kit', dshPlugin()) });
    const { install, installed } = fakeDsh(space);

    const unbuilt = await install('.', '--agent', 'dsh', '--plugin', 'kit');
    assert.equal(unbuilt.code, 1);
    assert.match(unbuilt.output, /没有 generated\/dsh\/kit；插件要带 dsh\.json，并先运行 agent-plugkit build/);
    await space.ok('build');

    const local = await install('.', '--agent', 'dsh', '--plugin', 'kit', '--dsh-profile', 'demo');
    assert.equal(local.code, 0, local.output);
    assert.match(local.output, /\[完成\] DSH：DSH 没有市场注册 CLI/);
    assert.match(local.output, /插件 kit 已安装/);
    assert.deepEqual(installed(), [`plugin --profile demo add ${space.path('generated/dsh/kit')}`]);

    const manual = await install('.', '--agent', 'dsh');
    assert.equal(manual.code, 1);
    assert.match(manual.output, /\[需手动\] DSH/);
    const desktop = await install('.', '--agent', 'dsh', '--plugin', 'kit', '--dsh-profile', 'desktop');
    assert.equal(desktop.code, 1);
    assert.match(desktop.output, /desktop profile/);

    const commit = '0123456789abcdef0123456789abcdef01234567';
    space.write({
      'remote/git': `#!/bin/sh\n[ "$1" = ls-remote ] && printf '${commit}\\tHEAD\\n'\nexit 0\n`,
    });
    chmodSync(space.path('remote/git'), 0o755);
    space.env = { ...space.env, PATH: [space.path('remote'), space.env.PATH].join(delimiter) };
    const remote = await install('owner/repo', '--agent', 'dsh', '--plugin', 'kit');
    assert.equal(remote.code, 0, remote.output);
    assert.deepEqual(installed(), [
      `plugin --profile web add git+https://github.com/owner/repo.git#${commit}&path:/generated/dsh/kit`,
    ]);
    const pinned = await install(
      ...['https://example.com/acme/plugins', '--agent', 'dsh', '--plugin', 'kit'],
      ...['--dsh-commit', commit.replaceAll('0', 'f'), '--dsh-path', 'packages/kit'],
    );
    assert.equal(pinned.code, 0, pinned.output);
    assert.deepEqual(installed(), [
      `plugin --profile web add git+https://example.com/acme/plugins.git#${commit.replaceAll('0', 'f')}&path:/packages/kit`,
    ]);
  });

  test('install --agent dsh：与源插件不一致的 bundle 不安装', async (space) => {
    const kit = at('kit', dshPlugin());
    space.write({ ...market('  - source: ./kit\n'), ...kit });
    const { install, installed } = fakeDsh(space);
    const refused = async (reason: RegExp): Promise<void> => {
      const { code, output } = await install('.', '--agent', 'dsh', '--plugin', 'kit');
      assert.equal(code, 1, output);
      assert.match(output, reason);
      assert.deepEqual(installed(), []);
    };
    await space.ok('build');

    const provider = 'generated/dsh/kit/lib/skill-provider.js';
    const original = space.text(provider);
    space.write({ [provider]: original.replaceAll('\n', '\r\n') });
    const converted = await install('.', '--agent', 'dsh', '--plugin', 'kit');
    assert.equal(converted.code, 0, `只差换行不算：\n${converted.output}`);

    space.write({ [provider]: `${original}// edited\n` });
    await refused(/generated\/dsh\/kit 已过期；请重新运行 agent-plugkit build/);
    space.write({ [provider]: original, 'kit/plugin.json': '{' });
    await refused(/无法核对 generated\/dsh\/kit，因为读不出这些插件：\.\/kit（plugin\.json: 不是合法的 JSON/);
    space.write({ ...kit, 'elsewhere.js': original });
    rmSync(space.path(provider));
    symlinkSync(space.path('elsewhere.js'), space.path(provider));
    await refused(/不能使用 generated\/dsh\/kit\/lib\/skill-provider\.js：路径不能穿过符号链接/);

    // build 不清理被 Git 忽略的文件，但它们会一起装进 DSH。
    await space.fails('build');
    rmSync(space.path(provider));
    await space.ok('build');
    space.write({ '.gitignore': 'node_modules/\n' }).commit();
    space.write({ 'generated/dsh/kit/node_modules/dep/index.js': '' });
    await space.ok('build', '--check');
    await refused(/generated\/dsh\/kit 里多出了 node_modules\/dep\/index\.js；它被 \.gitignore 忽略，.+请移走后重试/);
    rmSync(space.path('generated/dsh/kit/node_modules'), { recursive: true });
    space.write({ 'generated/dsh/kit/.gitignore': '*\n' });
    await refused(/generated\/dsh\/kit 里多出了 \.gitignore；/);
    rmSync(space.path('generated/dsh/kit/.gitignore'));
    assert.equal((await install('.', '--agent', 'dsh', '--plugin', 'kit')).code, 0);

    // 插件改名后留下的 bundle；generated/ 被忽略时 build 不会清理它，重新运行也没有用。
    space.write({ ...market('  []\n'), '.gitignore': '/generated/\n' }).commit();
    await refused(/没有插件会生成 generated\/dsh\/kit，它可能是以前留下的；请检查插件名、dsh\.json 和 clients/);
  });

  test('install --agent dsh：外部插件按锁定的提交核对，核对不了就不安装', async (space) => {
    const url = 'https://git.example.com/team/far.git';
    const far = new Workspace(space.path('far')).write(at('kit', dshPlugin())).commit();
    const local = new Workspace(space.path('market'));
    local.env = redirect({ [url]: far });
    local.write({
      ...market(`  - source: ${url}\n    path: kit\n    sha: ${head(far)}\n  - source: ./near\n`),
      ...at('near', {
        ...dshPlugin({ package: '@acme/near' }),
        'plugin.json': manifest('near', { version: '1.0.0' }),
      }),
    });
    const { install, installed } = fakeDsh(local);
    await local.ok('build');

    const both = await install('.', '--agent', 'dsh', '--plugin', 'kit', '--plugin', 'near');
    assert.equal(both.code, 0, both.output);
    assert.deepEqual(installed(), [
      `plugin --profile web add ${local.path('generated/dsh/kit')}`,
      `plugin --profile web add ${local.path('generated/dsh/near')}`,
    ]);

    const provider = 'generated/dsh/kit/lib/skill-provider.js';
    const original = local.text(provider);
    local.write({ [provider]: `${original}// edited\n` });
    const edited = await install('.', '--agent', 'dsh', '--plugin', 'kit');
    assert.equal(edited.code, 1);
    assert.match(edited.output, /generated\/dsh\/kit 已过期/);
    assert.deepEqual(installed(), []);

    // 缓存是空的，来源也访问不了。
    local.write({ [provider]: original });
    local.env = {
      ...local.env,
      ...redirect({ [url]: new Workspace(space.path('gone')) }),
      ...{ CALLS: local.env.CALLS, PATH: local.env.PATH, XDG_CACHE_HOME: space.path('cache') },
    };
    const unknown = await install('.', '--agent', 'dsh', '--plugin', 'kit');
    assert.equal(unknown.code, 1);
    assert.match(unknown.output, /无法核对 generated\/dsh\/kit，因为读不出这些插件：https:.+far\.git（无法从 .+ 取得提交/);
    assert.deepEqual(installed(), []);

    rmSync(space.path('cache'), { recursive: true });
    const near = await install('.', '--agent', 'dsh', '--plugin', 'near');
    assert.equal(near.code, 0, near.output);
    assert.equal(space.has('cache'), false, '本地插件不用访问外部来源');
  });
}

// --- 真实客户端：装了才跑，它们的配置都放在临时目录 ---

for (const [command, calls] of Object.entries({
  claude: [
    ['plugin', 'validate', '--strict', '.'],
    ['plugin', 'validate', '--strict', 'generated/claude/guard'],
  ],
  codex: [
    ['plugin', 'marketplace', 'add', '.'],
    ['plugin', 'add', 'notes@test-market'],
    ['plugin', 'add', 'guard@test-market'],
  ],
  grok: [['plugin', 'validate', 'generated/grok/guard']],
})) {
  test(`${command} 接受生成的文件`, async (space) => {
    const home = space.path('home');
    mkdirSync(home);
    space.env = {
      ...environment,
      PATH: [process.env.PATH, join(homedir(), '.grok/bin')].join(delimiter),
      HOME: home,
      CLAUDE_CONFIG_DIR: home,
      CODEX_HOME: home,
    };
    if ((await space.spawn(command, '--version')).code === undefined) {
      console.log(`⊘ 没有安装 ${command}，跳过`);
      return;
    }
    const event = [{ command: 'node', args: ['${PLUGIN_ROOT}/hook.mjs'] }];
    space.write({
      ...market('  - source: ./notes\n  - source: ./guard\n', 'description: For tests\n'),
      ...at('notes', { 'plugin.json': manifest('notes'), 'skills/notes/SKILL.md': skill('notes') }),
      ...at('guard', {
        'plugin.json': manifest(
          'guard',
          { version: '1.0.0', description: 'Guard', displayName: 'Guard', author: { name: 'Acme' } },
          '1.1.0',
        ),
        'skills/guard/SKILL.md': skill('guard'),
        'hook.mjs': '',
        'hooks.json': hooks(
          Object.fromEntries(
            ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'].map((name) => [
              name,
              event,
            ]),
          ),
        ),
        'mcp.json': mcp(
          {
            local: { type: 'stdio', command: 'node', args: ['server.mjs'] },
            docs: { type: 'streamable-http', url: 'https://example.com/mcp' },
          },
          '1.1.0',
        ),
        [`${EXTENSION}/claude/agents/reviewer.md`]:
          '---\nname: reviewer\ndescription: Reviews changes\n---\n\nReview the change.\n',
      }),
    });
    await space.ok('build');
    for (const call of calls) {
      const { code, output } = await space.spawn(command, ...call);
      assert.equal(code, 0, `${command} ${call.join(' ')}：\n${output}`);
    }
    if (command === 'codex') {
      const installed = space.path('home/plugins/cache/test-market/guard/1.0.0');
      assert.equal(existsSync(join(installed, RUNTIME)), true);
    }
  });
}

// --- 并发执行 ---

const only = process.argv[2];
const queue = tests.filter(([name]) => !only || name.includes(only)).entries();
let failed = 0;
await Promise.all(
  Array.from({ length: 8 }, async () => {
    for (const [index, [name, run]] of queue) {
      try {
        await run(new Workspace(join(temp, `case ${index}`)));
        console.log(`✓ ${name}`);
      } catch (error) {
        failed += 1;
        console.error(`✗ ${name}\n${(error as Error).stack}\n`);
      }
    }
  }),
);
rmSync(temp, { recursive: true, force: true });
if (failed > 0) {
  console.error(`✗ ${failed} 个用例失败`);
  process.exitCode = 1;
}
