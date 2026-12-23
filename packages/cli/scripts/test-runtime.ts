/**
 * 运行时的端到端测试：把一个标准插件生成为各客户端的适配包，再按客户端的方式执行生成的
 * hooks 和 MCP 配置。输入取自真实客户端，handler 收到的内容用官方 Schema 校验。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { adaptPlugin } from '../src/adapters/packages.js';
import { TARGETS } from '../src/adapters/targets.js';
import { loadPlugin } from '../src/application/load-plugin.js';
import { applyChanges, compareTree } from '../src/infrastructure/file-tree.js';
import { readSourceFiles } from '../src/infrastructure/source-files.js';
import { HOOK_EVENTS, schemaErrors, schemaId, type HookEvent } from '../src/schema/agent-plugins.js';

type Json = Record<string, any>;
type Client = 'claude' | 'codex' | 'cursor' | 'grok';

const CLIENTS: Client[] = ['claude', 'codex', 'cursor', 'grok'];
const windows = process.platform === 'win32';
const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-plugkit-runtime-')));
const work = join(temp, 'work');

// --- 源插件：每个事件都挂同一组 handler，用序号选择行为 ---

const OUTPUTS: Record<string, [output: string, exitCode?: number]> = {
  silent: [' \n'],
  context: ['{"additional_context":"ctx"}'],
  deny: ['{"decision":"deny","reason":"no"}'],
  allow: ['{"decision":"allow"}'],
  continue: ['{"decision":"continue","reason":"go on"}\n'],
  empty: ['{}'],
  extra: ['{"decision":"deny","reason":"no","more":1}'],
  garbage: ['oops'],
  crash: ['{"decision":"deny","reason":"no"}', 2],
  chinese: ['{"decision":"deny","reason":"不行"}'],
};

const source = join(temp, 'source');
const write = (path: string, content: string | Json): void => {
  mkdirSync(dirname(join(source, path)), { recursive: true });
  writeFileSync(
    join(source, path),
    typeof content === 'string' ? content : JSON.stringify(content),
  );
};
write('plugin.json', { $schema: schemaId('plugin', '1.1.0'), name: 'runtime-probe' });
write('hooks.json', {
  $schema: schemaId('hooks', '1.1.0'),
  hooks: Object.fromEntries(
    HOOK_EVENTS.map((event) => [
      event,
      [
        ...Object.values(OUTPUTS).map(([output, exitCode = 0]) => ({
          command: 'node',
          args: ['${PLUGIN_ROOT}/handler.mjs', output, `${exitCode}`, '${PLUGIN_DATA}/x', '${HOME} $1 "q"'],
        })),
        { command: 'node', args: ['leave.mjs'] },
        { command: 'node', args: ['leave.mjs', 'stay'] },
      ],
    ]),
  ),
});
write(
  'handler.mjs',
  `import { readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const [output, exitCode, ...args] = process.argv.slice(2);
const { PLUGIN_ROOT, PLUGIN_DATA } = process.env;
process.stderr.write('RECEIVED' + JSON.stringify({ input, args, cwd: process.cwd(), PLUGIN_ROOT, PLUGIN_DATA }) + '\\n');
process.stdout.write(output);
process.exitCode = Number(exitCode);
`,
);
write(
  'leave.mjs',
  `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit', detached: true });
if (process.argv[2] !== 'stay') child.unref();
process.stdout.write('{"decision":"deny","reason":"no"}');
process.stderr.write('LEFT' + child.pid + '\\n');
`,
);
write(
  'server/server.mjs',
  `import { createInterface } from 'node:readline';
const { PROBE, PLUGIN_ROOT, PLUGIN_DATA } = process.env;
console.log(JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2), PROBE, PLUGIN_ROOT, PLUGIN_DATA }));
createInterface({ input: process.stdin })
  .on('line', (line) => (line === 'exit' ? process.exit(7) : console.log('echo ' + line)))
  .on('close', () => process.argv.includes('stay') || process.exit(0));
if (process.argv.includes('stay')) setInterval(() => {}, 1000);
`,
);
write('bin/launch', '#!/bin/sh\nexec node "${0%/*}/../server/server.mjs" "$@"\n');
chmodSync(join(source, 'bin/launch'), 0o755);
write('bin/launch.cmd', '@node "%~dp0..\\server\\server.mjs" %*\r\n');
const AWKWARD = ['a b', '%PATH%', 'say "hi"', 'a&b|c^d', 'end\\', ''];
write('mcp.json', {
  $schema: schemaId('mcp', '1.1.0'),
  mcpServers: {
    rooted: {
      type: 'stdio',
      command: 'node',
      args: ['server/server.mjs', '${PLUGIN_DATA}/db', '${HOME}', '$${PLUGIN_ROOT}'],
      env: { PROBE: '${PLUGIN_ROOT}|${OTHER}' },
    },
    nested: { type: 'stdio', command: 'node', args: ['server.mjs'], cwd: './server' },
    stored: {
      type: 'stdio',
      command: 'node',
      args: ['${PLUGIN_ROOT}/server/server.mjs', 'stay'],
      cwd: '${PLUGIN_DATA}',
    },
    packaged: { type: 'stdio', command: windows ? './bin/launch.cmd' : './bin/launch', args: AWKWARD },
    named: { type: 'stdio', command: 'probe-tool', args: AWKWARD },
    missing: { type: 'stdio', command: 'agent-plugkit-no-such-program' },
  },
});

const { plugin, issues } = loadPlugin(readSourceFiles(source));
assert.ok(plugin, JSON.stringify(issues));

// probe-tool 在 PATH 上；Windows 上它只有 .cmd，与 npx 一样。
const tools = join(temp, 'tools');
mkdirSync(tools);
mkdirSync(work);
writeFileSync(
  join(tools, windows ? 'probe-tool.cmd' : 'probe-tool'),
  windows
    ? `@node "${join(source, 'server/server.mjs')}" %*\r\n`
    : `#!/bin/sh\nexec node '${join(source, 'server/server.mjs')}' "$@"\n`,
);
if (!windows) chmodSync(join(tools, 'probe-tool'), 0o755);

// --- 按客户端的方式执行 ---

/** 路径里有空格和非 ASCII 字符，检查生成的命令有没有写对引号。 */
const packageDir = (client: Client): string => join(temp, `${client} 适配包`);
const dataDir = (client: Client): string =>
  client === 'cursor'
    ? join(temp, 'share/agent-plugkit/cursor/test-market/runtime-probe')
    : join(temp, `${client} data`);

for (const client of CLIENTS) {
  const tree = adaptPlugin(plugin, client, 'test-market')!;
  mkdirSync(packageDir(client));
  applyChanges(packageDir(client), tree, compareTree(packageDir(client), tree, []));
}

const json = (client: Client, path: string): Json =>
  JSON.parse(String(adaptPlugin(plugin, client, 'test-market')!.get(path)!.bytes));

/** 各客户端执行之前就换成插件目录的变量。 */
const ROOTS: Record<Client, string> = {
  claude: '${CLAUDE_PLUGIN_ROOT}',
  codex: '${PLUGIN_ROOT}',
  cursor: '${CURSOR_PLUGIN_ROOT}',
  grok: '${GROK_PLUGIN_ROOT}',
};

/**
 * Codex 和 Cursor 的 hook 是一整条命令，交给 shell 执行。它们在 Windows 上先找 PowerShell 7，没有再用
 * 系统自带的 5.1，所以两种都测。
 */
const SHELLS = windows ? ['pwsh', 'powershell'] : ['/bin/sh'];

/** PowerShell 的参数和命令前后补的语句取自 Codex 和 Cursor 的源码，与 hook 无关的略去。 */
function shellArgs(client: Client, command: string, input: string): string[] {
  if (!windows) return ['-c', command];
  if (client === 'codex') {
    const script = `${command}\nif ($?) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1`;
    return ['-NoProfile', '-Command', script];
  }
  // Cursor 把输入存成文件，再用管道传给命令。它平时用预先启动的 PowerShell，这里只模拟现场启动。
  const file = join(mkdtempSync(join(temp, 'input-')), 'input.json');
  writeFileSync(file, input);
  const encodings = ['[Console]::OutputEncoding', '[Console]::InputEncoding', '$global:OutputEncoding'];
  const script = [
    ...encodings.map((name) => `try { ${name} = [System.Text.UTF8Encoding]::new($false) } catch { }`),
    `Get-Content -LiteralPath '${file}' -Raw -Encoding UTF8 | & { $input | ${command} }; ` +
      'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
  ];
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-c', script.join('\n')];
}

function start(client: Client, entry: Json, input = '', shell = SHELLS[0]!) {
  const fill = (text: string): string =>
    text
      .replaceAll(ROOTS[client], packageDir(client))
      .replaceAll('${GROK_PLUGIN_DATA}', client === 'grok' ? dataDir(client) : '$&');
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${tools}${delimiter}${process.env.PATH}`,
    XDG_DATA_HOME: join(temp, 'share'),
    LOCALAPPDATA: join(temp, 'share'),
    // 从另一个客户端里启动时会继承它的变量，不能当成自己的。
    CLAUDE_PLUGIN_DATA: join(temp, 'outer'),
    GROK_PLUGIN_DATA: join(temp, 'outer'),
    PLUGIN_DATA: join(temp, 'outer'),
    PLUGIN_ROOT: join(temp, 'outer'),
    ...(client === 'claude' && { CLAUDE_PLUGIN_DATA: dataDir(client) }),
    ...(client === 'grok' && entry.env === undefined && { GROK_PLUGIN_DATA: dataDir(client) }),
    ...(client === 'codex' && { PLUGIN_DATA: dataDir(client), PLUGIN_ROOT: packageDir(client) }),
    ...Object.fromEntries(Object.entries(entry.env ?? {}).map(([k, v]) => [k, fill(String(v))])),
  };
  const command = fill((windows && entry.commandWindows) || entry.command);
  const options = { cwd: work, env: environment };
  const child = entry.args
    ? spawn(command, entry.args.map(fill), options)
    : spawn(shell, shellArgs(client, command, input), options);
  child.stdin.on('error', () => {});
  return child;
}

async function finish(child: ReturnType<typeof start>, input = '') {
  const [stdout, stderr]: [Buffer[], Buffer[]] = [[], []];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  child.stdin.end(input);
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
}

const NATIVE_HOOKS: Record<Client, Json> = {
  claude: json('claude', 'hooks/hooks.json').hooks,
  codex: json('codex', 'plugin.json').extensions['com.openai'].hooks.hooks,
  cursor: json('cursor', 'hooks/hooks.json').hooks,
  grok: json('grok', 'hooks/hooks.json').hooks,
};

const queue: [name: string, run: () => Promise<void>][] = [];

interface Expectation {
  /** handler 收到的标准输入，公共字段除外。 */
  input?: Json;
  /** 交回客户端的输出；undefined 表示没有意见。 */
  output?: Json;
  /** 这次原生事件不算标准事件，handler 不该运行。 */
  skipped?: true;
  /** 运行时应当失败，stderr 里要有说明。 */
  error?: RegExp;
}

function hook(client: Client, native: string, behavior: string, fields: Json, expected: Expectation): void {
  const event = HOOK_EVENTS.find((name) => TARGETS[client].hooks!.events[name].includes(native))!;
  const groups = NATIVE_HOOKS[client][native];
  const handler = (groups[0].hooks ?? groups)[Object.keys(OUTPUTS).indexOf(behavior)];

  const run = async (shell?: string): Promise<void> => {
    const input = JSON.stringify({
      session_id: 's1',
      hook_event_name: native,
      ...(client === 'cursor' ? { conversation_id: 's1', workspace_roots: [work] } : { cwd: work }),
      ...fields,
    });
    const child = start(client, handler, input, shell);
    // Windows 上的 Cursor 已经从文件给出输入，自己的标准输入是空的。
    const result = await finish(child, windows && client === 'cursor' ? '' : input);
    const received = /^RECEIVED(.*)$/m.exec(result.stderr)?.[1];
    assert.equal(received === undefined, expected.skipped === true, result.stderr);
    assert.equal(result.code, expected.error ? 1 : 0, result.stderr);
    if (expected.error) assert.match(result.stderr, expected.error);
    assert.deepEqual(result.stdout ? JSON.parse(result.stdout) : undefined, expected.output);
    if (!received) return;

    const { input: standard, ...rest } = JSON.parse(received) as Json;
    const definition = `${event[0]!.toLowerCase()}${event.slice(1)}Input`;
    assert.deepEqual(schemaErrors('hooks', '1.1.0', standard, definition), []);
    if (expected.input) {
      assert.deepEqual(standard, {
        hook_event_name: event satisfies HookEvent,
        session_id: 's1',
        cwd: work,
        ...expected.input,
      });
    }
    assert.deepEqual(rest, {
      args: [`${dataDir(client)}/x`, '${HOME} $1 "q"'],
      cwd: packageDir(client),
      PLUGIN_ROOT: packageDir(client),
      PLUGIN_DATA: dataDir(client),
    });
  };
  const name = `${client} ${native} ${behavior} ${JSON.stringify(fields).slice(0, 90)}`;
  if (handler.args) queue.push([name, () => run()]);
  else for (const shell of SHELLS) queue.push([`${name} (${shell})`, () => run(shell)]);
}

// --- hooks：各客户端的真实输入 ---

const file = resolve(work, 'a.txt');
const shell = { name: 'shell', input: { command: 'ls' } };
const edit = { name: 'file.modify', input: { operations: [{ kind: 'edit', path: file }] } };
const ping = { name: 'mcp', input: { name: 'ping', arguments: { n: 1 } } };
const called = (tool_name: string, tool_input: Json, more: Json = {}): Json => ({
  tool_use_id: 't1',
  tool_name,
  tool_input,
  ...more,
});
/** Claude Code 的输出格式，Codex 相同，Grok 大部分相同。 */
const specific = (hookEventName: string, fields: Json): Json => ({
  hookSpecificOutput: { hookEventName, ...fields },
});
const injected = (event: string): Json => specific(event, { additionalContext: 'ctx' });
const denied = specific('PreToolUse', {
  permissionDecision: 'deny',
  permissionDecisionReason: 'no',
});

for (const [client, fresh, later] of [
  ['claude', 'startup', 'resume'],
  ['claude', 'clear', 'compact'],
  ['codex', 'startup', 'compact'],
  ['grok', 'new', 'resume'],
] as const) {
  hook(client, 'SessionStart', 'context', { source: fresh }, { input: {}, output: injected('SessionStart') });
  hook(client, 'SessionStart', 'context', { source: later }, { skipped: true });
}
hook('cursor', 'sessionStart', 'context', { composer_mode: 'agent' }, { input: {}, output: { additional_context: 'ctx' } });
hook('claude', 'SessionStart', 'silent', { source: 'startup', agent_id: 'sub' }, { skipped: true });

// 输入和输出都有中文：Windows 上 Codex 和 Cursor 的要经过 PowerShell，编码不能变。
for (const client of CLIENTS) {
  hook(client, TARGETS[client].hooks!.events.UserPromptSubmit[0]!, 'chinese', { prompt: '你好' }, {
    input: { prompt: '你好' },
    output: client === 'cursor' ? { continue: false, user_message: '不行' } : { decision: 'block', reason: '不行' },
  });
}
for (const client of ['claude', 'codex', 'grok'] as const) {
  hook(client, 'UserPromptSubmit', 'deny', { prompt: 'hi' }, { input: { prompt: 'hi' }, output: { decision: 'block', reason: 'no' } });
  hook(client, 'UserPromptSubmit', 'context', { prompt: 'hi' }, { output: injected('UserPromptSubmit') });
  hook(client, 'UserPromptSubmit', 'allow', { prompt: 'hi' }, { error: /not a valid UserPromptSubmit result/ });
  hook(client, 'Stop', 'continue', { stop_hook_active: true, ...(client === 'grok' && { reason: 'end_turn' }) }, {
    input: { continuation_active: true },
    output: { decision: 'block', reason: 'go on' },
  });
}
hook('cursor', 'beforeSubmitPrompt', 'deny', { prompt: 'hi', attachments: [] }, { input: { prompt: 'hi' }, output: { continue: false, user_message: 'no' } });
hook('cursor', 'beforeSubmitPrompt', 'context', { prompt: 'hi' }, { output: { additional_context: 'ctx' } });
hook('cursor', 'stop', 'continue', { status: 'completed', loop_count: 0 }, {
  input: { continuation_active: false },
  output: { followup_message: 'go on' },
});
hook('cursor', 'stop', 'continue', { status: 'aborted', loop_count: 0 }, { skipped: true });
hook('grok', 'Stop', 'continue', { reason: 'shutdown' }, { skipped: true });

// PreToolUse：意见的转换，以及每种工具的 profile。
hook('claude', 'PreToolUse', 'deny', called('Bash', { command: 'ls' }), {
  input: called('Bash', { command: 'ls' }, { tool_profile: shell }),
  output: denied,
});
hook('claude', 'PreToolUse', 'allow', called('Bash', { command: 'ls' }), {
  output: specific('PreToolUse', { permissionDecision: 'allow' }),
});
hook('codex', 'PreToolUse', 'deny', called('Bash', { command: 'ls' }), {
  input: called('Bash', { command: 'ls' }, { tool_profile: shell }),
  output: denied,
});
hook('codex', 'PreToolUse', 'allow', called('Bash', { command: 'ls' }), {});
hook('grok', 'PreToolUse', 'deny', called('run_terminal_command', { command: 'ls' }), {
  input: called('run_terminal_command', { command: 'ls' }, { tool_profile: shell }),
  output: { decision: 'deny', reason: 'no' },
});
hook('grok', 'PreToolUse', 'allow', called('run_terminal_command', { command: 'ls' }), { output: { decision: 'allow' } });
hook('cursor', 'preToolUse', 'deny', called('Shell', { command: 'ls' }, { cwd: work }), {
  input: called('Shell', { command: 'ls' }, { tool_profile: shell }),
  output: { permission: 'deny', user_message: 'no', agent_message: 'no' },
});
hook('cursor', 'preToolUse', 'allow', called('Shell', { command: 'ls' }), { output: { permission: 'allow' } });

const profiled = (client: Client, native: string, call: Json, tool_profile?: Json): void =>
  hook(client, native, 'silent', call, { input: { ...call, ...(tool_profile && { tool_profile }) } });
profiled('claude', 'PreToolUse', called('Edit', { file_path: file }), edit);
profiled('claude', 'PreToolUse', called('mcp__plugin_x_srv__ping', { n: 1 }), ping);
profiled('claude', 'PreToolUse', called('ToolSearch', { query: 'x' }));
profiled('claude', 'PreToolUse', called('WebSearch', { query: 'x' }), { name: 'web.search', input: { queries: ['x'] } });
profiled('grok', 'PreToolUse', called('srv__ping', { tool_name: 'srv__ping', tool_input: { n: 1 } }), ping);
profiled('cursor', 'preToolUse', called('MCP:ping', { n: 1 }), ping);
profiled('cursor', 'preToolUse', called('Write', { file_path: file, old_string: 'a', new_string: 'b' }), edit);
profiled('codex', 'PreToolUse', called('apply_patch', {
  command: '*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n-x\n+y\n*** Delete File: c.txt\n*** End Patch',
}), {
  name: 'file.modify',
  input: {
    operations: [
      { kind: 'edit', path: file },
      { kind: 'move', from: file, to: resolve(work, 'b.txt') },
      { kind: 'delete', path: resolve(work, 'c.txt') },
    ],
  },
});

// PostToolUse：成功、失败，以及无法确定结果时省略 profile。
const done = (
  client: Client,
  native: string,
  call: Json,
  outcome: Json,
  tool_result: unknown,
  tool_profile?: Json,
): void =>
  hook(client, native, 'silent', { ...call, ...outcome }, {
    input: { ...call, tool_result, ...(tool_profile && { tool_profile }) },
  });
const bash = called('Bash', { command: 'ls' });
const listed = { stdout: 'a.txt', stderr: '', interrupted: false };
done('claude', 'PostToolUse', bash, { tool_response: listed }, listed, {
  ...shell,
  result: { output: 'a.txt', exit_code: 0 },
});
done('claude', 'PostToolUseFailure', bash, { error: 'Exit code 1\nls: x', is_interrupt: false }, 'Exit code 1\nls: x', {
  ...shell,
  result: { output: 'ls: x', exit_code: 1 },
});
hook('claude', 'PostToolUseFailure', 'silent', { ...bash, error: 'stopped', is_interrupt: true }, { skipped: true });
hook('claude', 'PostToolUse', 'context', { ...bash, tool_response: listed }, { output: injected('PostToolUse') });
hook('claude', 'PostToolUseFailure', 'context', { ...bash, error: 'Exit code 1' }, { output: injected('PostToolUseFailure') });
// Codex 的 shell 结果没有退出码，按规范整个省略 profile。
done('codex', 'PostToolUse', bash, { tool_response: 'a.txt\n' }, 'a.txt\n');
const content = [{ type: 'text', text: 'pong' }];
done('codex', 'PostToolUse', called('mcp__srv__ping', { n: 1 }), { tool_response: { content } }, { content }, {
  ...ping,
  result: { content },
});
const terminal = called('run_terminal_command', { command: 'ls' });
const printed = { type: 'Bash', output_for_prompt: 'exit: 1\nls: x\n', exit_code: 1 };
done('grok', 'PostToolUse', terminal, { tool_response: printed }, printed, {
  ...shell,
  result: { output: 'ls: x\n', exit_code: 1 },
});
const ran = called('Shell', { command: 'ls' });
done('cursor', 'postToolUse', ran, { tool_output: '{"exitCode":0,"stdout":"a.txt"}' }, { exitCode: 0, stdout: 'a.txt' }, {
  ...shell,
  result: { output: 'a.txt', exit_code: 0 },
});
done('cursor', 'postToolUseFailure', ran, { error_message: 'timed out', failure_type: 'timeout' }, 'timed out');
hook('cursor', 'postToolUseFailure', 'silent', { ...ran, error_message: 'no', failure_type: 'permission_denied' }, { skipped: true });

// handler 出错时以 1 退出：2 在各家都表示拦截。
for (const client of CLIENTS) {
  const native = TARGETS[client].hooks!.events.PreToolUse[0]!;
  for (const behavior of ['empty', 'extra', 'continue', 'context']) {
    hook(client, native, behavior, bash, { error: /PreToolUse hook failed: .*not a valid PreToolUse result/ });
  }
  hook(client, native, 'garbage', bash, { error: /PreToolUse hook failed: SyntaxError/ });
  hook(client, native, 'crash', bash, { error: /PreToolUse hook failed: .*handler exited with status 2/ });
}

// handler 留下的后台进程占着输出：结果照样交回，客户端也不用等到它结束。
function leaves(client: Client, more: number, act: (child: ReturnType<typeof start>) => void, expected: Json): void {
  queue.push([
    `${client} handler 留下后台进程 ${more}`,
    async () => {
      const groups = NATIVE_HOOKS[client][TARGETS[client].hooks!.events.PreToolUse[0]!];
      const child = start(client, (groups[0].hooks ?? groups)[Object.keys(OUTPUTS).length + more]);
      child.stderr.once('data', () => act(child));
      const { code, stdout, stderr } = await finish(
        child,
        JSON.stringify({ session_id: 's1', cwd: work, hook_event_name: 'PreToolUse', ...bash }),
      );
      const left = Number(/^LEFT(\d+)$/m.exec(stderr)?.[1]);
      const waited = !alive(left);
      if (!waited) process.kill(left, 'SIGKILL');
      assert.equal(waited, false, `等到了后台进程结束：${stderr}`);
      assert.deepEqual({ code, output: stdout && JSON.parse(stdout) }, expected);
    },
  ]);
}
leaves('claude', 0, () => {}, { code: 0, output: denied });
leaves('codex', 0, () => {}, { code: 0, output: denied });
// 客户端超时后先发 SIGTERM；Windows 没有这个信号，会直接结束整棵进程树。
if (!windows) leaves('claude', 1, (child) => child.kill('SIGTERM'), { code: 1, output: '' });

// --- MCP：工作目录、占位符、命令查找和进程退出 ---

function server(client: Client, name: string, check: (report: Json, child: ReturnType<typeof start>) => unknown): void {
  queue.push([
    `${client} mcp ${name}`,
    async () => {
      const child = start(client, json(client, TARGETS[client].native!.mcp).mcpServers[name]);
      const errors: Buffer[] = [];
      child.stderr.on('data', (chunk) => errors.push(chunk));
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      let report: Json = {};
      try {
        const { value } = (await lines.next()) as { value?: string };
        assert.ok(value, Buffer.concat(errors).toString());
        report = JSON.parse(value) as Json;
        assert.equal(report.PLUGIN_ROOT, packageDir(client));
        assert.equal(report.PLUGIN_DATA, dataDir(client));
        child.stdin.write('hello\n');
        assert.equal(((await lines.next()) as { value: string }).value, 'echo hello');
        await check(report, child);
      } finally {
        child.kill('SIGKILL');
        if (report.pid && alive(report.pid)) process.kill(report.pid, 'SIGKILL');
      }
    },
  ]);
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

const exits = async (child: ReturnType<typeof start>, code: number): Promise<void> => {
  const [actual] = (await once(child, 'close')) as [number | null];
  assert.equal(actual, code);
};

for (const client of ['claude', 'cursor', 'grok'] as const) {
  server(client, 'rooted', async (report, child) => {
    assert.equal(report.cwd, packageDir(client));
    assert.deepEqual(report.args, [`${dataDir(client)}/db`, '${HOME}', `$${packageDir(client)}`]);
    assert.equal(report.PROBE, `${packageDir(client)}|\${OTHER}`);
    child.stdin.write('exit\n');
    await exits(child, 7);
  });
}
server('claude', 'nested', async (report, child) => {
  assert.equal(report.cwd, join(packageDir('claude'), 'server'));
  child.stdin.end();
  await exits(child, 0);
});
server('claude', 'stored', async (report, child) => {
  assert.equal(report.cwd, dataDir('claude'));
  if (windows) return; // Windows 没有 SIGTERM，客户端会结束整棵进程树
  child.kill('SIGTERM');
  await once(child, 'exit');
  assert.equal(alive(report.pid), false, '服务器进程没有随运行时退出');
});
for (const name of ['packaged', 'named']) {
  server('cursor', name, async (report, child) => {
    assert.deepEqual(report.args, AWKWARD);
    child.stdin.end();
    await exits(child, 0);
  });
}
queue.push([
  'mcp 命令不存在',
  async () => {
    const result = await finish(start('grok', json('grok', '.mcp.json').mcpServers.missing));
    assert.equal(result.code, 1);
    assert.match(result.stderr, /runtime-probe: MCP server missing failed: .*ENOENT/);
  },
]);

// --- 并发执行 ---

const total = queue.length;
const failures: string[] = [];
await Promise.all(
  Array.from({ length: 8 }, async () => {
    for (let next; (next = queue.shift()); ) {
      const [name, run] = next;
      await run().catch((error: Error) => failures.push(`✗ ${name}\n${error.message}`));
    }
  }),
);
if (existsSync(join(temp, 'outer'))) failures.push('✗ 用了外层客户端的数据目录');
rmSync(temp, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(failures.join('\n\n'));
  process.exitCode = 1;
}
console.log(`${failures.length === 0 ? '✓' : '✗'} 运行时：${total - failures.length}/${total} 项通过`);
