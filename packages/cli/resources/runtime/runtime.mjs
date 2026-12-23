// Runs a plugin's standard Agent Plugins hooks and MCP servers in a client that does not support
// them natively. Shipped by agent-plugkit inside generated packages; do not edit.
//
//   node runtime.mjs hook <event> <index>   stdin: the client's native hook input
//   node runtime.mjs mcp <server>           stdio: connected straight to the server
//
// runtime.json next to this file names the client and holds the plugin's hooks and MCP servers.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const { client, marketplace, plugin, hooks, mcpServers } = JSON.parse(
  readFileSync(join(here, 'runtime.json'), 'utf8'),
);
const data = dataDirectory();

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value !== '';
const fields = (value) => (isObject(value) ? value : {});

// --- Tool profiles -------------------------------------------------------------------------------
// One table per client, by native tool name. The specification wants a profile left out whenever the
// native call does not determine every value in it, so each helper returns undefined in that case.

const shell = (command) => (isText(command) ? { name: 'shell', input: { command } } : undefined);
const read = (path) => (path ? { name: 'file.read', input: { path } } : undefined);
const modify = (kind, path) =>
  path ? { name: 'file.modify', input: { operations: [{ kind, path }] } } : undefined;
const webSearch = (queries) =>
  queries.length > 0 && queries.every(isText)
    ? { name: 'web.search', input: { queries } }
    : undefined;
const webFetch = (url) =>
  /^https?:\/\/\S+$/i.test(url) ? { name: 'web.fetch', input: { url } } : undefined;
const mcp = (name, input) =>
  isText(name) ? { name: 'mcp', input: { name, arguments: fields(input) } } : undefined;

const TOOLS = {
  claude: {
    Bash: (input) => shell(input.command),
    PowerShell: (input) => shell(input.command),
    Monitor: (input) => shell(input.command),
    Read: (input, at) => read(at(input.file_path)),
    Write: (input, at) => modify('write', at(input.file_path)),
    Edit: (input, at) => modify('edit', at(input.file_path)),
    NotebookEdit: (input, at) => modify('edit', at(input.notebook_path)),
    WebFetch: (input) => webFetch(input.url),
    WebSearch: (input) => webSearch([input.query]),
  },
  codex: {
    Bash: (input) => shell(input.command),
    apply_patch: (input, at, native) =>
      native.tool_target_is_remote ? undefined : patch(input.command, at),
    webrun: codexWeb,
  },
  grok: {
    run_terminal_command: (input) => shell(input.command),
    read_file: (input, at) => read(at(input.target_file)),
    write: (input, at) => modify('write', at(input.file_path)),
    search_replace: (input, at) => modify('edit', at(input.file_path)),
    web_fetch: (input) => webFetch(input.url),
    web_search: (input) => webSearch([input.query]),
  },
  cursor: {
    Shell: (input) => shell(input.command),
    Read: (input, at) => read(at(input.file_path ?? input.path)),
    Delete: (input, at) => modify('delete', at(input.file_path ?? input.path)),
    // Cursor reports every file change as Write; only the input tells an edit from a full write.
    Write: (input, at) => {
      const path = at(input.file_path ?? input.path);
      if (typeof input.old_string === 'string') return modify('edit', path);
      return typeof (input.content ?? input.contents) === 'string'
        ? modify('write', path)
        : undefined;
    },
  },
};

/** The operations of a Codex patch: `*** Add File: a`, `*** Move to: b` and so on. */
function patch(text, at) {
  const kinds = { 'Add File': 'write', 'Update File': 'edit', 'Delete File': 'delete' };
  const operations = [];
  let current;
  for (const [, header, written] of String(text).matchAll(
    /^\*\*\* (Add File|Update File|Delete File|Move to): (.+?)\r?$/gm,
  )) {
    const path = at(written);
    if (!path) return undefined;
    operations.push(
      header === 'Move to'
        ? { kind: 'move', from: current, to: path }
        : { kind: kinds[header], path },
    );
    current = path;
  }
  return operations.length > 0 ? { name: 'file.modify', input: { operations } } : undefined;
}

/** Codex sends searches and page loads through one tool; only a call with a single purpose maps. */
function codexWeb({ response_length: _, ...request }) {
  const [[kind, items] = [], ...others] = Object.entries(request);
  if (others.length > 0 || !Array.isArray(items)) return undefined;
  if (kind === 'search_query') return webSearch(items.map((item) => item?.q));
  return kind === 'open' && items.length === 1 ? webFetch(items[0]?.ref_id) : undefined;
}

/** The name an MCP call was requested with, taken from the client's qualified tool name. */
function mcpCall(native) {
  const { tool_name: tool, tool_input: input } = native;
  if (client === 'cursor') return tool.startsWith('MCP:') ? mcp(tool.slice(4), input) : undefined;
  if (client === 'grok') {
    return fields(input).tool_name === tool ? mcp(afterServer(tool), input.tool_input) : undefined;
  }
  if (!tool.startsWith('mcp__')) return undefined;
  const server = fields(native.mcp_server).name;
  const prefix = isText(server) ? `mcp__${server.replace(/[^\w-]/g, '_')}__` : undefined;
  return mcp(
    prefix && tool.startsWith(prefix) ? tool.slice(prefix.length) : afterServer(tool.slice(5)),
    input,
  );
}

/** `server__tool` is only unambiguous while `__` occurs once. */
function afterServer(name) {
  const parts = name.split('__');
  return parts.length === 2 ? parts[1] : undefined;
}

function pendingProfile(native, cwd) {
  const at = (path) => (isText(path) && !path.startsWith('~') ? resolve(cwd, path) : undefined);
  const tools = TOOLS[client];
  return Object.hasOwn(tools, native.tool_name)
    ? tools[native.tool_name](fields(native.tool_input), at, native)
    : mcpCall(native);
}

const joined = (...streams) => streams.filter(isText).join('\n');

/** What a successful call returned, by client and profile. A missing entry leaves the profile out. */
const RESULTS = {
  claude: {
    // Claude Code only reports a success here; an interpreted non-zero code is not disclosed.
    shell: (result, input) =>
      typeof result.stdout === 'string' &&
      !result.interrupted &&
      !result.backgroundTaskId &&
      !input.run_in_background &&
      result.returnCodeInterpretation === undefined
        ? { output: joined(result.stdout, result.stderr), exit_code: 0 }
        : undefined,
    'file.modify': () => ({}),
    'web.fetch': ({ code, result }) =>
      Number.isInteger(code) && typeof result === 'string'
        ? { status_code: code, content: [{ type: 'text', text: result }] }
        : undefined,
    'web.search': ({ results }) =>
      Array.isArray(results)
        ? {
            items: results
              .flatMap((entry) => fields(entry).content ?? [])
              .filter((item) => isText(item?.url) && typeof item.title === 'string')
              .map(({ url, title }) => ({ url, title })),
          }
        : undefined,
  },
  codex: {
    'file.modify': (_, __, raw) => (/^Exit code: 0\b/.test(raw) ? {} : undefined),
    mcp: (result) => (Array.isArray(result.content) ? result : undefined),
  },
  grok: {
    shell: ({ exit_code, output_for_prompt: text }) =>
      Number.isInteger(exit_code) && typeof text === 'string'
        ? { output: text.replace(/^exit: -?\d+\n/, ''), exit_code }
        : undefined,
    'file.read': ({ FileContent: file, FileNotFound: error }) => {
      if (isText(error)) return { error };
      return typeof file?.content === 'string'
        ? { content: [{ type: 'text', text: file.content }] }
        : undefined;
    },
    'file.modify': (result) => (result.EditsApplied ? {} : undefined),
  },
  cursor: {
    shell: ({ exitCode, stdout, stderr }) =>
      Number.isInteger(exitCode) && typeof stdout === 'string'
        ? { output: joined(stdout, stderr), exit_code: exitCode }
        : undefined,
    'file.modify': () => ({}),
  },
};

function completedProfile(native, cwd, result, error) {
  const profile = pendingProfile(native, cwd);
  if (!profile) return undefined;
  if (error === undefined) {
    const value = RESULTS[client][profile.name]?.(
      fields(result),
      fields(native.tool_input),
      result,
    );
    return value && { ...profile, result: value };
  }
  if (profile.name === 'shell') {
    const line = /^Exit code (\d+)(?:\r?\n|$)/.exec(error);
    return line
      ? { ...profile, result: { output: error.slice(line[0].length), exit_code: Number(line[1]) } }
      : undefined;
  }
  return ['file.read', 'file.modify', 'web.search'].includes(profile.name) && error !== ''
    ? { ...profile, result: { error } }
    : undefined;
}

// --- Hooks ---------------------------------------------------------------------------------------

/** Whether a native event is an occurrence of the standard one. */
function applies(event, native) {
  const subagent = native.agent_id ?? native.subagentType;
  switch (event) {
    case 'SessionStart':
      return (
        client === 'cursor' ||
        (!subagent && ['startup', 'clear', 'fork', 'new'].includes(native.source))
      );
    case 'UserPromptSubmit':
      return !subagent;
    case 'PostToolUse':
      return !native.is_interrupt && native.failure_type !== 'permission_denied';
    case 'Stop':
      // Grok stops once more when the session closes, Cursor also when a turn is aborted.
      if (client === 'grok') return native.reason === 'end_turn';
      return client === 'cursor' ? native.status === 'completed' : !subagent;
    default:
      return true;
  }
}

/** The standard input of a hook event, with nothing in it but the fields the specification defines. */
function standardInput(event, native) {
  // Cursor names its workspace folders as URI paths: /c:/work on Windows.
  const workspace = native.workspace_roots?.[0]?.replace(/^\/(?=[a-z]:)/i, '');
  const cwd = native.cwd || workspace || process.cwd();
  const common = {
    hook_event_name: event,
    session_id: native.session_id ?? native.conversation_id,
    cwd,
  };
  if (event === 'UserPromptSubmit') return { ...common, prompt: native.prompt ?? '' };
  if (event === 'Stop') {
    return { ...common, continuation_active: Boolean(native.stop_hook_active || native.loop_count) };
  }
  if (event === 'SessionStart') return common;

  const call = {
    ...common,
    tool_use_id: native.tool_use_id,
    tool_name: native.tool_name,
    tool_input: native.tool_input ?? {},
  };
  if (event === 'PreToolUse') {
    const profile = pendingProfile(native, cwd);
    return profile ? { ...call, tool_profile: profile } : call;
  }
  const error = /failure$/i.test(native.hook_event_name)
    ? String(native.error ?? native.error_message ?? '')
    : undefined;
  const result = native.tool_response ?? parsed(native.tool_output) ?? null;
  const profile = completedProfile(native, cwd, result, error);
  return {
    ...call,
    tool_result: error ?? result,
    ...(profile && { tool_profile: profile }),
  };
}

/** Cursor sends tool results as JSON text. */
function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Checks a handler's output against the closed shapes of the specification. */
function opinion(event, stdout) {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout));
  const keys = Object.keys(fields(value)).sort().join();
  const decisions = { UserPromptSubmit: 'deny', PreToolUse: 'deny', Stop: 'continue' };
  if (keys === 'additional_context' && isText(value.additional_context)) {
    if (event !== 'PreToolUse' && event !== 'Stop') return { context: value.additional_context };
  }
  if (keys === 'decision,reason' && isText(value.reason) && value.decision === decisions[event]) {
    return value;
  }
  if (keys === 'decision' && value.decision === 'allow' && event === 'PreToolUse') return value;
  throw new Error(`output is not a valid ${event} result`);
}

/** The client's native form of a handler's output. */
function nativeOutput(event, native, { context, decision, reason }) {
  if (client === 'cursor') {
    if (context) return { additional_context: context };
    if (event === 'Stop') return { followup_message: reason };
    if (event === 'UserPromptSubmit') return { continue: false, user_message: reason };
    return { permission: decision, user_message: reason, agent_message: reason };
  }
  const hookEventName = native.hook_event_name;
  if (context) return { hookSpecificOutput: { hookEventName, additionalContext: context } };
  if (event !== 'PreToolUse') return { decision: 'block', reason };
  if (client === 'grok') return { decision, reason };
  // Codex rejects a bare allow, so there it counts as no opinion.
  if (client === 'codex' && decision === 'allow') return undefined;
  return {
    hookSpecificOutput: {
      hookEventName,
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  };
}

async function runHook(event, index) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const native = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!applies(event, native)) return;

  const { command, args } = hooks[event][index];
  const input = JSON.stringify(standardInput(event, native));
  const { code, signal, stdout } = await run(command, args, { input });
  if (code !== 0) throw new Error(`handler exited with ${signal ?? `status ${code}`}`);
  if (/^[ \t\r\n]*$/.test(stdout.toString('latin1'))) return;
  const result = nativeOutput(event, native, opinion(event, stdout));
  if (result) process.stdout.write(JSON.stringify(result));
}

// --- MCP servers ---------------------------------------------------------------------------------

async function runServer(name) {
  const { command, args, env = {}, cwd = root } = mcpServers[name];
  const { code } = await run(command, args, {
    cwd: resolve(root, expand(cwd)),
    env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, expand(value)])),
  });
  process.exitCode = code ?? 1;
}

// --- Processes -----------------------------------------------------------------------------------

/**
 * The client's data directory for this plugin. Only the client's own variable counts, because a
 * client started from within another one inherits the other's variables.
 */
function dataDirectory() {
  const variable = {
    claude: 'CLAUDE_PLUGIN_DATA',
    codex: 'PLUGIN_DATA',
    grok: 'GROK_PLUGIN_DATA',
  }[client];
  const provided = variable && process.env[variable];
  if (provided && !provided.includes('${')) return provided;
  const base =
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(base, 'agent-plugkit', client, marketplace, plugin);
}

/** Replaces the two standard placeholders once; anything else that looks like one is literal. */
function expand(value) {
  return value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/g, (_, name) => (name === 'ROOT' ? root : data));
}

/**
 * Starts a plugin subprocess with the environment, arguments and directory the standard defines.
 * @param {string} command
 * @param {string[] | undefined} args
 * @param {{ cwd?: string, env?: Record<string, string>, input?: string }} options
 */
function run(command, args = [], { cwd = root, env = {}, input }) {
  mkdirSync(data, { recursive: true });
  if (!existsSync(cwd)) throw new Error(`working directory does not exist: ${cwd}`);
  const environment = { ...process.env, ...env, PLUGIN_ROOT: root, PLUGIN_DATA: data };
  const program = command.startsWith('./') ? resolve(root, command) : command;
  const [file, list, options] = invocation(program, args.map(expand), environment);
  return new Promise((done, fail) => {
    const child = spawn(file, list, {
      ...options,
      cwd,
      env: environment,
      stdio: input === undefined ? 'inherit' : 'pipe',
      windowsHide: true,
    });
    for (const signal of /** @type {const} */ (['SIGHUP', 'SIGINT', 'SIGTERM'])) {
      process.on(signal, () => child.kill(signal));
    }
    const chunks = [];
    child.stdout?.on('data', (chunk) => chunks.push(chunk));
    child.stderr?.on('data', (chunk) => process.stderr.write(chunk));
    child.stdin?.on('error', () => {}); // A handler may exit without reading its input.
    child.stdin?.end(input);
    const finish = (code, signal) => {
      for (const stream of child.stdio) stream?.destroy();
      done({ code, signal, stdout: Buffer.concat(chunks) });
    };
    child.on('error', fail);
    child.on('close', finish);
    // A handler can leave a background process behind that keeps its output open, so 'close' may never
    // come. What the handler wrote is waiting to be read by the time it exits: allow a moment, then
    // one more turn of the event loop, which reads it even if this process was held up meanwhile.
    child.on('exit', (...result) => setTimeout(setImmediate, 100, finish, ...result).unref());
  });
}

/** Windows finds no .cmd or .bat file by its bare name and only runs one through cmd.exe. */
function invocation(program, args, environment) {
  if (process.platform !== 'win32') return [program, args, {}];
  const extensions = (environment.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';');
  const directories = /[\\/]/.test(program)
    ? ['']
    : (environment.PATH ?? environment.Path ?? '').split(';');
  const file = directories
    .flatMap((directory) => ['', ...extensions].map((ext) => join(directory, program + ext)))
    .find((path) => /\.(com|exe|bat|cmd)$/i.test(path) && statSync(path, { throwIfNoEntry: false })?.isFile());
  if (!file || !/\.(bat|cmd)$/i.test(file)) return [file ?? program, args, {}];
  // Quoting as in the Rust standard library: the %cd:~,% trick keeps %NAME% from being expanded.
  const quoted = args.map(
    (arg) =>
      `"${arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1').replace(/%/g, '%%cd:~,%')}"`,
  );
  return [
    environment.ComSpec ?? 'cmd.exe',
    ['/e:ON', '/v:OFF', '/d', '/c', `"${[`"${file}"`, ...quoted].join(' ')}"`],
    { windowsVerbatimArguments: true },
  ];
}

const [mode, target, index] = process.argv.slice(2);
try {
  await (mode === 'hook' ? runHook(target, Number(index)) : runServer(target));
} catch (error) {
  // Exit code 1 is a failure without an opinion. 2 would block the action in every client.
  const label = mode === 'hook' ? `${target} hook` : `MCP server ${target}`;
  process.stderr.write(`[agent-plugkit] ${plugin}: ${label} failed: ${error}\n`);
  process.exitCode = 1;
}
// If a handler ignores its input, Windows keeps this process alive until nothing holds that pipe any
// more, not even a background process. Output is written synchronously there, so it is safe to leave.
if (process.platform === 'win32') process.exit();
