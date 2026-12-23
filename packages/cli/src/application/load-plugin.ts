/**
 * 读取并校验一个标准插件包。输入是文件清单，不直接碰磁盘；所有发现的问题一次报全。
 */

import { posix } from 'node:path';
import { HOOKS_FILE, ownManifest } from '../adapters/targets.js';
import { subtree, type FileTree } from '../infrastructure/file-tree.js';
import type { SourceFiles } from '../infrastructure/source-files.js';
import {
  HOOK_EVENTS,
  ICON,
  SKILL_NAME,
  schemaErrors,
  schemaId,
  specVersionOf,
  type Extensions,
  type Hooks,
  type McpServer,
  type McpServers,
  type PluginManifest,
  type SpecVersion,
} from '../schema/agent-plugins.js';
import { dshErrors, type DshConfig } from '../schema/dsh.js';
import { NAMESPACE, PACKAGE_CLIENTS, hookHints } from '../schema/extension.js';
import { frontmatterString, parseFrontmatter } from '../utils/frontmatter.js';

export interface Issue {
  readonly level: 'error' | 'warning';
  readonly message: string;
}

export interface Skill {
  /** 同时是 skills/ 下的目录名。 */
  readonly name: string;
  readonly description: string;
  readonly frontmatter: Readonly<Record<string, unknown>>;
}

export interface Plugin {
  readonly specVersion: SpecVersion;
  readonly manifest: PluginManifest;
  /** 合格的 skill。 */
  readonly skills: readonly Skill[];
  readonly servers: McpServers;
  readonly hooks: Hooks;
  /** 有 dsh.json 才有。 */
  readonly dsh?: DshConfig;
  readonly files: FileTree;
}

/** 官方 Schema 里用正则表达的规则，换成说得清楚的话。 */
const NAME_RULE =
  'name 须为 1–64 个小写字母、数字、"-" 或 "."，首尾是字母或数字，且没有连续的 "--" 或 ".."';

/** 源包根目录上会被某些客户端自动加载的原生路径。 */
const NATIVE_PATHS = [
  '.claude-plugin/',
  '.codex-plugin/',
  '.cursor-plugin/',
  '.grok-plugin/',
  '.mcp.json',
  '.lsp.json',
  HOOKS_FILE,
  'agents/',
  'commands/',
  'rules/',
];

/**
 * external 表示插件来自别的仓库，市场维护者改不了它：不影响生成结果的问题降为警告，
 * 只对作者有用的建议不再提示。
 */
export function loadPlugin(
  { files, links, nested }: SourceFiles,
  { external = false } = {},
): { readonly plugin?: Plugin; readonly issues: readonly Issue[] } {
  const issues: Issue[] = [];
  const error = (message: string): void => void issues.push({ level: 'error', message });
  const warn = (message: string): void => void issues.push({ level: 'warning', message });

  const readJson = (path: string): unknown => {
    const text = files.get(path)?.bytes.toString('utf8');
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch (cause) {
      const reason = text.startsWith('\uFEFF') ? '开头有 BOM，请存成不带 BOM 的 UTF-8' : (cause as Error).message;
      error(`${path}: 不是合法的 JSON（${reason}）`);
      return undefined;
    }
  };

  if (!files.has('plugin.json')) {
    error('缺少 plugin.json：标准插件的根目录必须有这份清单');
    return { issues };
  }
  const manifest = readJson('plugin.json') as PluginManifest | undefined;
  if (manifest === undefined) return { issues };
  const specVersion = specVersionOf('plugin', manifest);
  if (!specVersion) {
    error(`plugin.json: $schema 须为 ${schemaId('plugin', '1.0.0')} 或对应的 1.1.0 标识`);
    return { issues };
  }
  const problems = schemaErrors('plugin', specVersion, manifest).map((message) =>
    message.startsWith('name: ') ? NAME_RULE : message,
  );
  for (const message of new Set(problems)) error(`plugin.json: ${message}`);

  const component = (kind: 'mcp' | 'hooks'): Record<string, unknown> => {
    const value = readJson(`${kind}.json`) as Record<string, unknown> | undefined;
    if (value === undefined) return {};
    if (kind === 'hooks' && specVersion === '1.0.0') {
      if (external) warn('hooks.json: 这个包声明的是 1.0.0，其中的 hooks 不会生效');
      else error('hooks.json: 1.1.0 才有 hooks，请把所有清单的 $schema 一并改为 1.1.0');
      return {};
    }
    if (specVersionOf(kind, value) !== specVersion) {
      error(`${kind}.json: $schema 须为 ${schemaId(kind, specVersion)}，与 plugin.json 同一版本`);
      return {};
    }
    // server 逐个按自己的类型校验，这里只看外层。
    const shell = kind === 'mcp' && isObject(value.mcpServers) ? { ...value, mcpServers: {} } : value;
    const problems = schemaErrors(kind, specVersion, shell);
    for (const message of problems) error(`${kind}.json: ${message}`);
    const content = value[kind === 'mcp' ? 'mcpServers' : 'hooks'];
    return problems.length === 0 && isObject(content) ? content : {};
  };

  // --- 路径与命令 ---

  const hasDirectory = (path: string): boolean =>
    path === '.' || [...files.keys()].some((file) => file.startsWith(`${path}/`));

  const checkCommand = (at: string, command: string): void => {
    if (!command.startsWith('./')) {
      if (/[\\/\s]/.test(command)) {
        error(`${at}: command 只能是一个程序名，或以 ./ 开头的包内路径；参数写进 args`);
      }
      return;
    }
    const path = posix.normalize(command);
    const file = files.get(path);
    if (path.startsWith('../')) error(`${at}: ${command} 越出了插件目录`);
    else if (!file) error(`${at}: 包里没有 ${command}，文件不存在或被 .gitignore 忽略`);
    else if (!file.executable && !/\.(exe|com|cmd|bat)$/i.test(path)) {
      error(`${at}: ${command} 没有可执行权限（chmod +x；Windows 上用 git add --chmod=+x）`);
    }
  };

  const checkArguments = (at: string, values: readonly string[]): void => {
    for (const value of values) {
      const path = /^\$\{PLUGIN_ROOT\}\/(.+)$/.exec(value)?.[1];
      if (path && !files.has(posix.normalize(path)) && !hasDirectory(posix.normalize(path))) {
        warn(`${at}: 包里没有 ${value}，文件不存在或被 .gitignore 忽略`);
      }
    }
  };

  const checkWorkingDirectory = (at: string, cwd: string): void => {
    const [, base, rest = '.'] = /^(\.|\$\{PLUGIN_(?:ROOT|DATA)\})(?:\/(.*))?$/.exec(cwd) ?? [];
    if (!base) return; // Schema 已经报过
    const path = posix.normalize(rest || '.').replace(/\/$/, '');
    if (path === '..' || path.startsWith('../')) error(`${at}: cwd ${cwd} 越界`);
    else if (base !== '${PLUGIN_DATA}' && !hasDirectory(path)) {
      error(`${at}: cwd ${cwd} 不存在（Git 不保存空目录）`);
    }
  };

  // --- 组件 ---

  const servers = component('mcp') as McpServers;
  for (const [name, server] of Object.entries(servers)) {
    const at = `mcp.json 的 ${name}`;
    const problems = serverErrors(specVersion, server);
    for (const message of problems) error(`${at}: ${message}`);
    if (problems.length > 0) continue;
    checkExtensions(at, server.extensions, [], error);
    if (server.type === 'stdio') {
      checkCommand(at, server.command);
      checkArguments(at, [...(server.args ?? []), ...Object.values(server.env ?? {})]);
      if (server.cwd !== undefined) checkWorkingDirectory(at, server.cwd);
    } else if (JSON.stringify([server.url, server.headers]).includes('${')) {
      warn(`${at}: 标准不展开 url 和 headers 里的 \${…}，但 Claude Code、Cursor、Grok 会展开`);
    }
  }

  const hooks = component('hooks') as Hooks;
  for (const event of HOOK_EVENTS) {
    for (const [index, handler] of (hooks[event] ?? []).entries()) {
      const at = `hooks.json 的 ${event}[${index}]`;
      checkCommand(at, handler.command);
      checkArguments(at, handler.args ?? []);
      checkExtensions(at, handler.extensions, ['timeout', 'statusMessage'], error);
      const { timeout, statusMessage } = hookHints(handler);
      // Codex 遇到小数会丢掉这个插件的全部 hooks。
      if (timeout !== undefined && !(Number.isSafeInteger(timeout) && timeout > 0)) {
        error(`${at}: timeout 须为正整数，单位是秒`);
      }
      if (statusMessage !== undefined && typeof statusMessage !== 'string') {
        error(`${at}: statusMessage 须为字符串`);
      }
    }
  }

  // 规范让客户端跳过不合格的 skill，其余照常加载。
  const skillIssue = external ? warn : error;
  const skills: Skill[] = [];
  for (const directory of childDirectories(files, 'skills')) {
    const file = files.get(`skills/${directory}/SKILL.md`);
    if (!file) {
      warn(`skills/${directory}/ 里没有 SKILL.md，不会被识别为 skill`);
      continue;
    }
    const skill = readSkill(directory, file.bytes.toString('utf8'));
    if (Array.isArray(skill)) {
      for (const message of skill) skillIssue(`skills/${directory}/SKILL.md: ${message}`);
    } else skills.push(skill);
  }

  // --- 扩展目录与布局 ---

  checkExtensions('plugin.json', manifest.extensions, [], error);
  for (const child of children(files, NAMESPACE)) {
    if (child !== 'dsh.json' && !PACKAGE_CLIENTS.some((client) => `${client}/` === child)) {
      error(`${NAMESPACE}/${child}: 只能放 ${PACKAGE_CLIENTS.join('/、')}/ 和 dsh.json`);
    }
  }
  const dsh = readJson(`${NAMESPACE}/dsh.json`) as DshConfig | undefined;
  if (dsh !== undefined) {
    for (const message of dshErrors(dsh)) error(`${NAMESPACE}/dsh.json: ${message}`);
  }
  for (const client of PACKAGE_CLIENTS) {
    const own = ownManifest(files, client);
    if (own && subtree(files, `${NAMESPACE}/${client}`).size > 0) {
      error(`${own} 与 ${NAMESPACE}/${client}/ 只能留一个`);
    }
  }
  for (const { path, resolved } of links) {
    if (!resolved) warn(`${path}: 符号链接的目标不在插件目录里，不会带进适配包`);
    else if (!external) warn(`${path}: 符号链接在 Codex 安装时会丢失`);
  }
  for (const path of nested) warn(`${path}: 嵌套的 Git 仓库不会带进适配包`);
  const [pointer] = external ? [...files].filter(([, { bytes }]) => isLfsPointer(bytes)) : [];
  if (pointer) warn(`${pointer[0]}: 内容存放在 Git LFS 里，适配包只会带上指针文件`);
  if (specVersion === '1.1.0') {
    const extra = [...files.keys()].filter((path) => path.startsWith('assets/') && !ICON.test(path));
    if (extra.length > 0) {
      warn(`${extra[0]}: 1.1.0 的 assets/ 只能放图标 icon.<扩展名>，其他文件请换个目录`);
    }
  }
  if (!external) {
    const native = NATIVE_PATHS.filter((path) =>
      [...files.keys()].some((file) => file === path || (path.endsWith('/') && file.startsWith(path))),
    );
    if (native.length > 0) {
      warn(
        `${native.join('、')} 不属于标准，但会被部分客户端自动加载；` +
          `只给某个客户端的内容请移到 ${NAMESPACE}/<client>/`,
      );
    }
  }

  return issues.some(({ level }) => level === 'error')
    ? { issues }
    : { plugin: { specVersion, manifest, skills, servers, hooks, dsh, files }, issues };
}

const SERVER_DEFINITIONS: Readonly<Record<string, string>> = {
  stdio: 'stdioServer',
  'streamable-http': 'streamableHttpServer',
  sse: 'sseServer',
};

function serverErrors(version: SpecVersion, server: McpServer): string[] {
  const definition = SERVER_DEFINITIONS[(server as Partial<McpServer> | null)?.type ?? ''];
  if (!definition) return ['type 须为 stdio、streamable-http 或 sse'];
  const problems = schemaErrors('mcp', version, server, definition).map((message) =>
    message.startsWith('cwd: ')
      ? 'cwd 须以 ./ 开头，或以 ${PLUGIN_ROOT}、${PLUGIN_DATA} 开头'
      : message,
  );
  if (problems.length > 0 || server.type === 'stdio') return problems;

  const url = URL.canParse(server.url) ? new URL(server.url) : undefined;
  if (!url || !/^https?:$/.test(url.protocol)) problems.push('url 须为完整的 HTTP(S) 地址');
  else {
    if (url.username || url.password || server.url.includes('#')) {
      problems.push('url 不能含用户信息或 # 片段');
    }
    if (url.protocol === 'http:' && !/^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname)) {
      problems.push('url 须用 HTTPS，只有本机地址可以用 HTTP');
    }
  }
  const names = Object.keys(server.headers ?? {});
  if (new Set(names.map((name) => name.toLowerCase())).size < names.length) {
    problems.push('headers 里有只差大小写的重名项');
  }
  for (const [name, value] of Object.entries(server.headers ?? {})) {
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name) || !/^[\t\x20-\x7e\x80-\xff]*$/.test(value)) {
      problems.push(`headers 里的 ${name} 不是合法的 HTTP 头`);
    }
  }
  return problems;
}

/** 按 Agent Skills 规范读取 SKILL.md；不合格时返回原因。 */
function readSkill(directory: string, content: string): Skill | string[] {
  const frontmatter = parseFrontmatter(content);
  if (!frontmatter.ok) {
    const { failure } = frontmatter;
    return [
      failure.kind === 'invalid-yaml'
        ? `frontmatter 不是合法的 YAML（${failure.message}）`
        : failure.kind === 'unterminated'
          ? 'frontmatter 缺少结尾的 ---'
          : 'frontmatter 须为键值对',
    ];
  }
  if (!frontmatter.present) return ['缺少 frontmatter'];
  const problems: string[] = [];
  const name = frontmatterString(frontmatter.data, 'name');
  if (name !== directory) problems.push(`name 须与目录名 ${directory} 一致`);
  if (!SKILL_NAME.test(directory)) {
    problems.push('目录名须为 1–64 个小写字母、数字，用单个 - 连接');
  }
  const description = frontmatterString(frontmatter.data, 'description');
  if (!description) return [...problems, '缺少 description'];
  if (description.length > 1024) problems.push('description 不能超过 1024 个字符');
  return problems.length > 0
    ? problems
    : { name: directory, description, frontmatter: frontmatter.data };
}

function checkExtensions(
  at: string,
  extensions: Extensions | undefined,
  allowed: readonly string[],
  error: (message: string) => void,
): void {
  for (const key of Object.keys(extensions?.[NAMESPACE] ?? {})) {
    if (!allowed.includes(key)) {
      error(
        `${at}: extensions["${NAMESPACE}"] 不支持 ${key}` +
          (allowed.length > 0 ? `，只有 ${allowed.join('、')}` : `，扩展内容放在 ${NAMESPACE}/ 目录`),
      );
    }
  }
}

function isLfsPointer(bytes: Buffer): boolean {
  return bytes.length < 1024 && bytes.toString('latin1').startsWith('version https://git-lfs');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 目录的直接子项，子目录以 / 结尾。 */
function children(files: FileTree, directory: string): string[] {
  return [
    ...new Set([...subtree(files, directory).keys()].map((path) => /^[^/]+\/?/.exec(path)![0])),
  ];
}

function childDirectories(files: FileTree, directory: string): string[] {
  return children(files, directory)
    .filter((name) => name.endsWith('/'))
    .map((name) => name.slice(0, -1));
}
