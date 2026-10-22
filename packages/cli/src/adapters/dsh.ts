/**
 * DSH distribution adapter.
 *
 * DSH does not read Agent Plugins `plugin.json`. Its installation unit is a
 * bundle: an npm/Git package whose `package.json` declares
 * `dsh.bundle.patch`, plus a `cordis.patch.yml` that inserts Loader rows.
 * Its marketplace is a separate `format: 1` JSON index of published bundles.
 *
 * This adapter derives both from `platform.dsh` in `plugin.yaml`. It never
 * imports DSH packages; the generated provider only uses the documented
 * `ctx.skills.registerProvider` seam.
 */

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import semver from 'semver';
import { stringify as stringifyYaml } from 'yaml';
import type {
  DshLocalizedText,
  DshPlatform,
  DshRelease,
  DshSource,
  PluginMcp,
  PluginYaml,
} from '../schema/plugin-yaml.js';
import { isStdioMcp } from './mcp.js';
import {
  authorizeExistingDirectory,
  resolveAuthorizedPath,
  type AuthorizedRoot,
} from '../infrastructure/authorized-path.js';
import {
  frontmatterString,
  parseFrontmatter,
} from '../utils/frontmatter.js';

export const DSH_PACKAGE_NAME_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
export const DSH_GIT_COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
export const DSH_PACKAGE_MARKER = 'agentPlugkit';
export const DSH_MARKET_FILENAME = 'dsh-market.json';
export const DSH_DEFAULT_PATCH = 'cordis.patch.yml';

const DSH_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u;
const LANGUAGE_ID_PATTERN = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/u;
const DSH_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9._@+-]+$/u;

export interface DshMarketplaceMetadata {
  readonly name: string;
  readonly description?: string;
}

export interface DshPluginSource {
  readonly directoryName: string;
  readonly config: PluginYaml;
}

export interface DshBundleArtifacts {
  /** Parsed `package.json` value; callers serialize it deterministically. */
  readonly packageJson: Record<string, unknown>;
  /** Relative POSIX path from the plugin root, without a leading `./`. */
  readonly patchRelativePath: string;
  readonly patch: string;
  /** Previous generated patch path when the declaration moved it. */
  readonly obsoletePatchRelativePath?: string;
  /** Exact source bytes used to derive skill metadata, for revision checks. */
  readonly sourceFiles: readonly {
    readonly relativePath: string;
    readonly bytes: Uint8Array;
  }[];
  /** Present only when the plugin declares skills. */
  readonly skillProvider?: {
    readonly relativePath: string;
    readonly source: string;
    readonly manifestRelativePath: string;
    readonly manifest: string;
  };
  readonly warnings: readonly string[];
}

export interface DshMarketIndexBuild {
  /** Null when no plugin has `platform.dsh.release`. */
  readonly index: Record<string, unknown> | null;
  readonly pluginNames: readonly string[];
  readonly warnings: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} 必须是非空字符串`);
  }
  return value;
}

const TITLE_ACRONYMS = new Set(['mcp', 'lsp', 'dsh', 'api', 'cli']);

function humanizeId(value: string): string {
  return value
    .split(/[-_]/u)
    .filter(Boolean)
    .map((part) =>
      TITLE_ACRONYMS.has(part.toLowerCase())
        ? part.toUpperCase()
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join(' ');
}

function assertLocalizedText(
  value: DshLocalizedText | undefined,
  label: string,
): DshLocalizedText | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`${label} 必须是本地化文本对象`);
  }
  const en = asNonEmptyString(value.en, `${label}.en`);
  for (const [language, text] of Object.entries(value)) {
    if (!LANGUAGE_ID_PATTERN.test(language)) {
      throw new Error(
        `${label}.${language} 不是合法的小写语言标识`,
      );
    }
    asNonEmptyString(text, `${label}.${language}`);
  }
  return { ...value, en };
}

function assertDshPackageName(value: string, label: string): string {
  if (value.length > 214 || !DSH_PACKAGE_NAME_PATTERN.test(value)) {
    throw new Error(`${label} 不是合法的 npm 包名: ${value}`);
  }
  return value;
}

function assertDshVersion(value: string): string {
  if (semver.valid(value) !== value) {
    throw new Error(`DSH 版本必须是精确 SemVer: ${value}`);
  }
  return value;
}

function assertDshRange(value: string, label: string): string {
  if (value.startsWith('workspace:')) {
    throw new Error(`${label} 不能使用 workspace: range`);
  }
  if (semver.validRange(value) === null) {
    throw new Error(`${label} 不是合法的 SemVer range: ${value}`);
  }
  return value;
}

function assertHttpUrl(
  value: string,
  label: string,
  protocols: readonly string[] = ['http:', 'https:'],
): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} 必须是绝对 URL: ${value}`);
  }
  if (!protocols.includes(url.protocol)) {
    throw new Error(`${label} 必须使用 ${protocols.join(' 或 ')}: ${value}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(`${label} 不能包含凭据`);
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error(`${label} 不能包含 query 或 fragment`);
  }
  return value;
}

function httpResourceUrl(value: string, label: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} 必须是绝对 URL: ${value}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${label} 必须使用 https: 或 http: ${value}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(`${label} 不能包含凭据`);
  }
  return url.href;
}

function assertDshSource(value: DshSource, label: string): DshSource {
  if (!isRecord(value)) {
    throw new Error(`${label} 必须是 npm 或 git 来源`);
  }
  if (value.type === 'npm') {
    const registry = value.registry;
    if (registry !== undefined) {
      assertHttpUrl(
        asNonEmptyString(registry, `${label}.registry`),
        `${label}.registry`,
      );
    }
    return {
      type: 'npm',
      ...(registry === undefined ? {} : { registry }),
    };
  }
  if (value.type === 'git') {
    const url = assertHttpUrl(
      asNonEmptyString(value.url, `${label}.url`),
      `${label}.url`,
      ['https:'],
    );
    const canonical = new URL(url);
    if (canonical.href !== url) {
      throw new Error(`${label}.url 必须是规范化 URL`);
    }
    if (canonical.pathname.split('/').filter(Boolean).length < 2) {
      throw new Error(`${label}.url 必须包含至少两段仓库路径`);
    }
    if (/\.(?:tgz|tar\.gz)$/iu.test(canonical.pathname)) {
      throw new Error(`${label}.url 必须指向仓库而不是 tarball`);
    }
    const commit = asNonEmptyString(value.commit, `${label}.commit`);
    if (!DSH_GIT_COMMIT_PATTERN.test(commit)) {
      throw new Error(`${label}.commit 必须是 40 位小写十六进制 commit`);
    }
    const path = value.path;
    if (path !== undefined) {
      assertDshRelativePath(path, `${label}.path`);
    }
    return {
      type: 'git',
      url,
      commit,
      ...(path === undefined ? {} : { path }),
    };
  }
  throw new Error(`${label}.type 必须是 npm 或 git`);
}

function assertDshRelativePath(value: string, label: string): string {
  const normalized = value.replace(/^\.\//u, '');
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('\\') ||
    normalized.split('/').some(
      (segment) =>
        segment === '' ||
        segment === '.' ||
        segment === '..' ||
        !DSH_PATH_SEGMENT_PATTERN.test(segment),
    )
  ) {
    throw new Error(
      `${label} 必须是安全的相对 POSIX 路径（允许字母、数字和 ._@+-）: ${value}`,
    );
  }
  return normalized;
}

function assertPublishTimestamp(value: number): number {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value >= 100_000_000_000
  ) {
    throw new Error(
      'platform.dsh.release.publishTimestamp 必须是 [0, 10^11) 的 Unix 秒整数',
    );
  }
  return value;
}

function packageNameOf(config: PluginYaml, dsh: DshPlatform): string {
  return assertDshPackageName(
    dsh.package ?? config.name,
    'platform.dsh.package',
  );
}

function patchRelativePathOf(dsh: DshPlatform): string {
  return assertDshRelativePath(
    dsh.bundle?.patch ?? DSH_DEFAULT_PATCH,
    'platform.dsh.bundle.patch',
  );
}

/** Excludes source and platform artifacts; cleanup also requires generated-package ownership. */
export function isSafeDshPatchPath(patchRelativePath: string, config: PluginYaml): boolean {
  const reservedPatchPaths = new Set([
    'plugin.yaml',
    'package.json',
    'plugin.json',
    'mcp.json',
    '.mcp.json',
    '.lsp.json',
    'hooks',
    'skills',
    'lib',
    'lib/skill-provider.js',
    'lib/skill-manifest.json',
    '.claude-plugin',
    '.codex-plugin',
  ]);
  const reservedPatchPrefixes = [
    '.claude-plugin/',
    '.codex-plugin/',
    'hooks/',
    'skills/',
  ];
  const icon = config.platform?.dsh?.icon;
  const iconPath =
    icon === undefined || icon.startsWith('data:') || /^https?:\/\//u.test(icon)
      ? undefined
      : normalizeIconRelativePath(icon);

  return !(
    reservedPatchPaths.has(patchRelativePath) ||
    reservedPatchPrefixes.some((prefix) =>
      patchRelativePath.startsWith(prefix),
    ) ||
    (iconPath !== undefined && patchRelativePath === iconPath) ||
    (config.components.skills ?? []).some((skill) => {
      const directory = assertDshRelativePath(
        skill.path,
        `Skill "${skill.name}" 的 path`,
      );
      return (
        patchRelativePath === directory ||
        patchRelativePath.startsWith(`${directory}/`)
      );
    })
  );
}

function normalizeIconRelativePath(value: string): string {
  return assertDshRelativePath(
    value.replace(/^\.\//u, ''),
    'platform.dsh.icon',
  );
}

function assertIconFileExists(
  value: string,
  authorization: AuthorizedRoot,
): string {
  const normalized = normalizeIconRelativePath(value);
  if (!existsSync(resolveAuthorizedPath(authorization, normalized))) {
    throw new Error(`platform.dsh.icon 指向的文件不存在: ${value}`);
  }
  return normalized;
}

function iconForPackage(
  dsh: DshPlatform,
  authorization: AuthorizedRoot,
): { readonly packageIcon?: string; readonly file?: string } {
  if (dsh.icon === undefined) return {};
  if (dsh.icon.startsWith('data:') || /^https?:\/\//u.test(dsh.icon)) {
    return { packageIcon: dsh.icon };
  }
  const file = assertIconFileExists(dsh.icon, authorization);
  return { packageIcon: `./${file}`, file };
}

function dshLabelIds(config: PluginYaml, dsh: DshPlatform): string[] {
  const labels = new Set<string>(dsh.labels ?? []);
  if ((config.components.skills ?? []).length > 0) labels.add('skill');
  if ((config.components.mcp ?? []).length > 0) labels.add('mcp');
  return [...labels];
}

function sanitizeLoaderId(value: string): string {
  const normalized = value
    .replace(/[^A-Za-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return normalized.length === 0 ? 'plugin' : normalized;
}

function loaderId(
  pluginName: string,
  kind: string,
  suffix: string,
  used: Set<string>,
): string {
  const base = `apk-${sanitizeLoaderId(pluginName)}-${kind}-${sanitizeLoaderId(suffix)}`;
  let candidate = base;
  let index = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${index}`;
    index += 1;
  }
  used.add(candidate);
  return candidate;
}

function dshMcpConfig(
  mcp: PluginMcp,
): { readonly config: Record<string, unknown>; readonly serverName: string } {
  if (!DSH_SERVER_NAME_PATTERN.test(mcp.name)) {
    throw new Error(
      `MCP server name "${mcp.name}" 不符合 DSH 的 [A-Za-z0-9_-]{1,32} 约束`,
    );
  }
  if (isStdioMcp(mcp)) {
    const command = asNonEmptyString(mcp.command, `MCP "${mcp.name}" command`);
    if (
      command.startsWith('./') ||
      command.startsWith('../') ||
      command.startsWith('PLUGIN_ROOT') ||
      command.startsWith('PLUGIN_DATA') ||
      command === 'PLUGIN_ROOT' ||
      command === 'PLUGIN_DATA'
    ) {
      throw new Error(
        `MCP "${mcp.name}" 的 command 是 bundle 相对路径；DSH 从进程 cwd 启动，无法静态解析。请改用 PATH 中的命令或绝对路径。`,
      );
    }
    if (mcp.cwd !== undefined) {
      if (
        !isAbsolute(mcp.cwd) ||
        mcp.cwd.startsWith('PLUGIN_ROOT') ||
        mcp.cwd.startsWith('PLUGIN_DATA')
      ) {
        throw new Error(
          `MCP "${mcp.name}" 的 cwd 必须是绝对路径；DSH 无法从 bundle 静态解析相对 cwd。`,
        );
      }
    }
    for (const argument of mcp.args ?? []) {
      if (
        argument.startsWith('./') ||
        argument.startsWith('../') ||
        argument.startsWith('PLUGIN_ROOT') ||
        argument.startsWith('PLUGIN_DATA')
      ) {
        throw new Error(
          `MCP "${mcp.name}" 的 args 包含 bundle 相对路径 "${argument}"；DSH 从进程 cwd 启动，无法静态解析。请改用绝对路径或由服务器自行定位的资源。`,
        );
      }
    }
    return {
      serverName: mcp.name,
      config: {
        serverName: mcp.name,
        transport: 'stdio',
        command,
        ...(mcp.args === undefined ? {} : { args: mcp.args }),
        ...(mcp.env === undefined ? {} : { env: mcp.env }),
        ...(mcp.cwd === undefined ? {} : { cwd: mcp.cwd }),
      },
    };
  }
  if (mcp.type === 'sse') {
    throw new Error(
      `MCP "${mcp.name}" 使用 sse；DSH 只支持 stdio 和 streamable-http，无法生成 DSH bundle。`,
    );
  }
  httpResourceUrl(mcp.url, `MCP "${mcp.name}" url`);
  return {
    serverName: mcp.name,
    config: {
      serverName: mcp.name,
      transport: 'streamable-http',
      url: mcp.url,
      ...(mcp.headers === undefined ? {} : { headers: mcp.headers }),
    },
  };
}

function buildPatch(
  config: PluginYaml,
  packageName: string,
  hasSkills: boolean,
  warnings: string[],
): string {
  const rows: Array<Record<string, unknown>> = [];
  const usedIds = new Set<string>();
  if (hasSkills) {
    rows.push({
      id: loaderId(config.name, 'skills', 'provider', usedIds),
      name: `${packageName}/skill-provider`,
    });
  }
  for (const mcp of config.components.mcp ?? []) {
    const mapped = dshMcpConfig(mcp);
    rows.push({
      id: loaderId(config.name, 'mcp', mapped.serverName, usedIds),
      name: '@deepseek-ai/dsh-mcp-client',
      config: mapped.config,
    });
  }
  if ((config.components.hooks ?? []).length > 0) {
    warnings.push(
      `DSH 0.2.1-rc.2 没有 hooks 的声明式消费者；已保留 skills/MCP bundle，但未映射 hooks。`,
    );
  }
  if ((config.components.lsp ?? []).length > 0) {
    warnings.push(
      `DSH 0.2.1-rc.2 没有 LSP 的声明式消费者；已保留 skills/MCP bundle，但未映射 LSP。`,
    );
  }
  if (rows.length === 0) {
    throw new Error(
      'platform.dsh 只支持 skills 和 MCP；当前插件没有可生成的 DSH bundle 内容。',
    );
  }
  return stringifyYaml([{ insert: rows }], {
    lineWidth: 0,
    blockQuote: false,
  });
}

interface DshSkillManifestEntry {
  readonly name: string;
  readonly description: string;
  readonly directory: string;
  readonly invocation: {
    readonly modelInvocable: boolean;
    readonly userInvocable: boolean;
  };
}

function parseFrontmatterBoolean(
  value: unknown,
  fallback: boolean,
): boolean | undefined {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const normalized = value.toLowerCase();
  if (
    normalized === 'true' ||
    normalized === 'yes' ||
    normalized === 'on' ||
    normalized === '1'
  ) {
    return true;
  }
  if (
    normalized === 'false' ||
    normalized === 'no' ||
    normalized === 'off' ||
    normalized === '0'
  ) {
    return false;
  }
  return undefined;
}

function buildSkillManifest(
  config: PluginYaml,
  authorization: AuthorizedRoot,
): { readonly manifest: string; readonly sourceFiles: DshBundleArtifacts['sourceFiles'] } | undefined {
  const skills = config.components.skills ?? [];
  if (skills.length === 0) return undefined;
  const entries: DshSkillManifestEntry[] = [];
  const sourceFiles: Array<{ relativePath: string; bytes: Uint8Array }> = [];
  for (const skill of skills) {
    const directory = assertDshRelativePath(
      skill.path,
      `Skill "${skill.name}" 的 path`,
    );
    const skillFile = resolveAuthorizedPath(
      authorization,
      `${directory}/SKILL.md`,
    );
    if (!existsSync(skillFile)) {
      throw new Error(`Skill "${skill.name}" 缺少 SKILL.md: ${directory}/SKILL.md`);
    }
    const bytes = readFileSync(skillFile);
    sourceFiles.push({ relativePath: `${directory}/SKILL.md`, bytes });
    const parsed = parseFrontmatter(bytes.toString('utf-8'));
    if (!parsed.ok) {
      throw new Error(
        `Skill "${skill.name}" 的 SKILL.md frontmatter 无法解析: ${parsed.failure.kind}`,
      );
    }
    const name =
      frontmatterString(parsed.data, 'name') ?? skill.name;
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(name)) {
      throw new Error(`Skill "${skill.name}" 的 DSH name 不是 kebab-case: ${name}`);
    }
    const description =
      frontmatterString(parsed.data, 'description') ??
      skill.description ??
      config.description;
    if (description.trim().length === 0) {
      throw new Error(`Skill "${skill.name}" 缺少 description，无法生成 DSH provider`);
    }
    const disabled = parseFrontmatterBoolean(
      parsed.data['disable-model-invocation'],
      false,
    );
    const userInvocable = parseFrontmatterBoolean(
      parsed.data['user-invocable'],
      true,
    );
    if (disabled === undefined || userInvocable === undefined) {
      throw new Error(
        `Skill "${skill.name}" 的 invocation 字段不是 DSH 支持的布尔值`,
      );
    }
    entries.push({
      name,
      description,
      directory,
      invocation: {
        modelInvocable: !disabled,
        userInvocable,
      },
    });
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  return {
    manifest: `${JSON.stringify({ version: 1, skills: entries }, null, 2)}\n`,
    sourceFiles,
  };
}

function skillProviderSource(packageName: string): string {
  const providerName = `agent-plugkit-${sanitizeLoaderId(packageName)}`;
  const providerNameLiteral = JSON.stringify(providerName);

  return `/**
 * Generated by agent-plugkit. Do not edit by hand.
 *
 * DSH provider for the Agent Skills content of this bundle. The build-time
 * manifest carries frontmatter metadata; the body is read on demand so edits
 * to SKILL.md do not require a rebuild. This module has no npm dependencies.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PROVIDER_NAME = ${providerNameLiteral}
// DSH's standard precedence for packaged skill providers.
const BUNDLED_SKILL_RANK = 600
const MANIFEST_URL = new URL('./skill-manifest.json', import.meta.url)
const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/
const DIRECTORY = /^[A-Za-z0-9._@+-]+(?:\\/[A-Za-z0-9._@+-]+)*$/

async function candidates() {
  let manifest
  try {
    manifest = JSON.parse(await readFile(MANIFEST_URL, 'utf8'))
  } catch {
    return []
  }
  if (manifest === null || typeof manifest !== 'object' || !Array.isArray(manifest.skills)) {
    return []
  }
  const found = []
  for (const entry of manifest.skills) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.name !== 'string' || !SKILL_NAME.test(entry.name)) continue
    if (typeof entry.description !== 'string' || entry.description.trim() === '') continue
    if (typeof entry.directory !== 'string' || !DIRECTORY.test(entry.directory)) continue
    const invocation = entry.invocation
    if (invocation === null || typeof invocation !== 'object') continue
    if (typeof invocation.modelInvocable !== 'boolean' || typeof invocation.userInvocable !== 'boolean') continue
    const directory = new URL('../' + entry.directory + '/', import.meta.url)
    const locator = new URL('SKILL.md', directory)
    found.push({
      name: entry.name,
      description: entry.description,
      invocation: {
        modelInvocable: invocation.modelInvocable,
        userInvocable: invocation.userInvocable,
      },
      provider: PROVIDER_NAME,
      source: 'bundled',
      rank: BUNDLED_SKILL_RANK,
      resourceBase: {
        kind: 'directory',
        path: fileURLToPath(directory),
      },
      locator: pathToFileURL(fileURLToPath(locator)).href,
    })
  }
  found.sort((left, right) => left.name.localeCompare(right.name))
  return found
}

const provider = {
  name: PROVIDER_NAME,
  list: () => candidates(),
  async get(candidate) {
    const content = await readFile(fileURLToPath(candidate.locator), 'utf8')
    return { ...candidate, content }
  },
}

export const name = PROVIDER_NAME
export const inject = ['skills']

export function apply(ctx) {
  ctx.skills.registerProvider(() => provider)
}
`;
}

function packageJsonFor(
  config: PluginYaml,
  dsh: DshPlatform,
  authorization: AuthorizedRoot,
  patchRelativePath: string,
  hasSkills: boolean,
): Record<string, unknown> {
  const packageName = packageNameOf(config, dsh);
  const version = assertDshVersion(config.version);
  const engines = assertDshRange(
    asNonEmptyString(dsh.engines?.dsh, 'platform.dsh.engines.dsh'),
    'platform.dsh.engines.dsh',
  );
  const icon = iconForPackage(dsh, authorization);
  const files = new Set<string>([patchRelativePath]);
  if (hasSkills) {
    files.add('skills');
    files.add('lib');
  }
  if (icon.file !== undefined) files.add(icon.file);

  return {
    name: packageName,
    version,
    description: config.description,
    type: 'module',
    ...(config.author === undefined
      ? {}
      : {
          author: {
            name: config.author.name,
            ...(config.author.email === undefined
              ? {}
              : { email: config.author.email }),
            ...(config.author.url === undefined
              ? {}
              : { url: config.author.url }),
          },
        }),
    ...(config.homepage === undefined ? {} : { homepage: config.homepage }),
    ...(config.repository === undefined
      ? {}
      : { repository: config.repository }),
    ...(config.license === undefined ? {} : { license: config.license }),
    ...(config.tags === undefined || config.tags.length === 0
      ? {}
      : { keywords: config.tags }),
    ...(icon.packageIcon === undefined ? {} : { icon: icon.packageIcon }),
    engines: { dsh: engines },
    dsh: {
      manifestVersion: 1,
      bundle: { patch: `./${patchRelativePath}` },
    },
    ...(hasSkills
      ? {
          main: 'lib/skill-provider.js',
          exports: {
            '.': './lib/skill-provider.js',
            './skill-provider': './lib/skill-provider.js',
            [`./${patchRelativePath}`]: `./${patchRelativePath}`,
            './package.json': './package.json',
          },
        }
      : {}),
    files: [...files],
    [DSH_PACKAGE_MARKER]: {
      generated: true,
      kind: 'dsh-bundle',
      version: 1,
    },
  };
}

/**
 * Build the DSH bundle artifacts for one plugin. Returns null when the plugin
 * does not opt in with `platform.dsh`.
 */
export function buildDshBundleArtifacts(
  config: PluginYaml,
  pluginDirectory: string,
): DshBundleArtifacts | null {
  const dsh = config.platform?.dsh;
  if (dsh === undefined) return null;

  assertDshPackageName(
    dsh.package ?? config.name,
    'platform.dsh.package',
  );
  assertDshVersion(config.version);
  assertDshRange(
    asNonEmptyString(dsh.engines?.dsh, 'platform.dsh.engines.dsh'),
    'platform.dsh.engines.dsh',
  );
  assertLocalizedText(dsh.title, 'platform.dsh.title');
  assertLocalizedText(dsh.description, 'platform.dsh.description');

  const authorization = authorizeExistingDirectory(pluginDirectory);
  const packagePath = resolveAuthorizedPath(authorization, 'package.json');
  let previousPatch: string | undefined;
  if (existsSync(packagePath)) {
    let existing: unknown;
    try {
      existing = JSON.parse(readFileSync(packagePath, 'utf-8')) as unknown;
    } catch {
      throw new Error(
        'plugins 目录下的 package.json 不是有效 JSON；无法确认它是否由 agent-plugkit 生成。',
      );
    }
    if (!isGeneratedDshPackageJson(existing)) {
      throw new Error(
        'plugin 根目录已有手写的 package.json；platform.dsh 需要生成自己的 package.json。请移走该文件或确认后删除。',
      );
    }
    if (isRecord(existing) && isRecord(existing.dsh) && isRecord(existing.dsh.bundle)) {
      const previous = existing.dsh.bundle.patch;
      if (typeof previous === 'string') {
        previousPatch = assertDshRelativePath(previous, '生成的 dsh.bundle.patch');
      }
    }
  }

  const patchRelativePath = patchRelativePathOf(dsh);
  const patchPath = resolveAuthorizedPath(
    authorization,
    patchRelativePath,
  );
  const hasSkills = (config.components.skills ?? []).length > 0;
  if (!isSafeDshPatchPath(patchRelativePath, config)) {
    throw new Error(
      'DSH bundle.patch 不能覆盖 plugin.yaml、package.json、客户端生成文件、图标或 skill 源文件；请使用 cordis.patch.yml 或独立目录。',
    );
  }
  if (existsSync(patchPath) && previousPatch !== patchRelativePath) {
    throw new Error(
      `${patchRelativePath} 已存在，且不是此前生成的 DSH patch；不能覆盖用户文件，请选择新的 patch 路径。`,
    );
  }

  const warnings: string[] = [];
  const skillManifest = buildSkillManifest(config, authorization);
  const patch = buildPatch(config, packageNameOf(config, dsh), hasSkills, warnings);
  const packageJson = packageJsonFor(
    config,
    dsh,
    authorization,
    patchRelativePath,
    hasSkills,
  );

  return {
    packageJson,
    patchRelativePath,
    patch,
    ...(previousPatch === undefined ||
    previousPatch === patchRelativePath ||
    !isSafeDshPatchPath(previousPatch, config)
      ? {}
      : { obsoletePatchRelativePath: previousPatch }),
    sourceFiles: skillManifest?.sourceFiles ?? [],
    ...(hasSkills
      ? {
          skillProvider: {
            relativePath: 'lib/skill-provider.js',
            source: skillProviderSource(packageNameOf(config, dsh)),
            manifestRelativePath: 'lib/skill-manifest.json',
            manifest: skillManifest?.manifest ?? '',
          },
        }
      : {}),
    warnings,
  };
}

/** True only for a package.json this CLI generated for a DSH bundle. */
export function isGeneratedDshPackageJson(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const marker = value[DSH_PACKAGE_MARKER];
  return (
    isRecord(marker) &&
    marker.generated === true &&
    marker.kind === 'dsh-bundle'
  );
}

function normalizeRepositoryUrl(
  value: string,
  directory: string,
): { readonly url: string; readonly directory: string } | undefined {
  let normalized = value.trim();
  if (normalized.startsWith('git+')) normalized = normalized.slice(4);
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(.+)$/u.exec(normalized);
  if (scp !== null) {
    normalized = `https://${scp[1]}/${scp[2]}`;
  } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(normalized)) {
    normalized = `https://github.com/${normalized}`;
  }
  normalized = normalized.replace(/\.git$/u, '').replace(/\/$/u, '');
  try {
    const url = new URL(normalized);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username !== '' || url.password !== '') return undefined;
    return {
      url: `${url.origin}${url.pathname}`.replace(/\/$/u, ''),
      directory,
    };
  } catch {
    return undefined;
  }
}

function validateDshDataIcon(value: string): string {
  const match = /^data:image\/(?:svg\+xml|png|jpeg|webp);base64,([A-Za-z0-9+/]*={0,2})$/u.exec(
    value,
  );
  if (match === null || match[1] === undefined || match[1] === '') {
    throw new Error(
      'platform.dsh.icon 的 data URL 必须是 base64 SVG、PNG、JPEG 或 WebP',
    );
  }
  const payload = match[1];
  const decodedBytes =
    (payload.length / 4) * 3 -
    (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
  if (decodedBytes > 32 * 1024) {
    throw new Error('platform.dsh.icon 的内联图标不能超过 32 KiB');
  }
  return value;
}

function indexIcon(
  dsh: DshPlatform,
  directoryName: string,
): string | undefined {
  if (dsh.icon === undefined) return undefined;
  if (dsh.icon.startsWith('data:')) {
    return validateDshDataIcon(dsh.icon);
  }
  if (/^https?:\/\//u.test(dsh.icon)) {
    return httpResourceUrl(dsh.icon, 'platform.dsh.icon');
  }
  const file = normalizeIconRelativePath(dsh.icon);
  return `plugins/${directoryName}/${file}`;
}

function dshReleaseOf(
  config: PluginYaml,
  dsh: DshPlatform,
): DshRelease | undefined {
  if (dsh.release === undefined) return undefined;
  if (!isRecord(dsh.release)) {
    throw new Error(`插件 ${config.name} 的 platform.dsh.release 必须是对象`);
  }
  const release = dsh.release;
  return {
    source: assertDshSource(
      release.source,
      `插件 ${config.name} 的 platform.dsh.release.source`,
    ),
    publishTimestamp: assertPublishTimestamp(release.publishTimestamp),
  };
}

/** Validate a DSH release declaration without generating artifacts. */
export function validateDshReleaseDeclaration(config: PluginYaml): void {
  const dsh = config.platform?.dsh;
  if (dsh === undefined) return;
  assertDshRange(
    asNonEmptyString(dsh.engines?.dsh, 'platform.dsh.engines.dsh'),
    'platform.dsh.engines.dsh',
  );
  dshReleaseOf(config, dsh);
}

function marketVersion(
  config: PluginYaml,
  dsh: DshPlatform,
  directoryName: string,
  release: DshRelease,
): Record<string, unknown> {
  const version = assertDshVersion(config.version);
  const source = release.source;
  const normalizedSource: DshSource =
    source.type === 'git'
      ? {
          ...source,
          path: source.path ?? `plugins/${directoryName}`,
        }
      : source;
  return {
    version,
    publishTimestamp: release.publishTimestamp,
    source: normalizedSource,
    engines: {
      dsh: assertDshRange(
        asNonEmptyString(dsh.engines?.dsh, 'platform.dsh.engines.dsh'),
        'platform.dsh.engines.dsh',
      ),
    },
  };
}

/**
 * Build a DSH format-1 market index from plugin declarations.
 *
 * Plugins without `platform.dsh.release` are intentionally skipped: a local
 * bundle can be installed with `install-repo --agent dsh --plugin <name>`
 * without being a published market entry. A plugin with a release block is
 * validated strictly.
 */
export function buildDshMarketIndex(
  marketplace: DshMarketplaceMetadata,
  plugins: readonly DshPluginSource[],
): DshMarketIndexBuild {
  const warnings: string[] = [];
  const entries: Array<Record<string, unknown>> = [];
  const included: string[] = [];
  const categories = new Map<string, string>();
  const labels = new Map<string, string>();
  const seenNames = new Set<string>();

  for (const { directoryName, config } of plugins) {
    const dsh = config.platform?.dsh;
    if (dsh === undefined) continue;
    const release = dshReleaseOf(config, dsh);
    if (release === undefined) {
      warnings.push(
        `插件 ${config.name} 声明了 platform.dsh 但没有 release，未写入 ${DSH_MARKET_FILENAME}`,
      );
      continue;
    }

    const packageName = packageNameOf(config, dsh);
    if (seenNames.has(packageName)) {
      throw new Error(`DSH index 中包名重复: ${packageName}`);
    }
    seenNames.add(packageName);

    const category = dsh.category ?? config.category;
    if (category !== undefined) {
      categories.set(category, humanizeId(category) || category);
    }
    const labelIds = dshLabelIds(config, dsh);
    for (const label of labelIds) {
      labels.set(label, humanizeId(label) || label);
    }

    const title =
      assertLocalizedText(dsh.title, `插件 ${config.name} 的 platform.dsh.title`) ??
      { en: humanizeId(config.name) || config.name };
    const description =
      assertLocalizedText(
        dsh.description,
        `插件 ${config.name} 的 platform.dsh.description`,
      ) ?? { en: config.description };
    const homepage =
      config.homepage === undefined
        ? undefined
        : (() => {
            try {
              return httpResourceUrl(config.homepage, 'homepage');
            } catch {
              warnings.push(
                `插件 ${config.name} 的 homepage 不是 http(s) URL，未写入 DSH index`,
              );
              return undefined;
            }
          })();
    const repository =
      config.repository === undefined
        ? undefined
        : normalizeRepositoryUrl(
            config.repository,
            dsh.repository?.directory ?? `plugins/${directoryName}`,
          );
    if (config.repository !== undefined && repository === undefined) {
      warnings.push(
        `插件 ${config.name} 的 repository 无法归一化为 https URL，未写入 DSH index`,
      );
    }
    const icon = indexIcon(dsh, directoryName);
    const keywords = dsh.keywords ?? config.tags ?? [];

    entries.push({
      name: packageName,
      title,
      description,
      ...(icon === undefined ? {} : { icon }),
      ...(config.author?.name === undefined
        ? {}
        : { author: config.author.name }),
      ...(homepage === undefined ? {} : { homepage }),
      ...(repository === undefined ? {} : { repository }),
      metadata: {
        ...(category === undefined ? {} : { category }),
        labels: labelIds,
        keywords,
      },
      versions: [marketVersion(config, dsh, directoryName, release)],
    });
    included.push(config.name);
  }

  if (entries.length === 0) {
    return { index: null, pluginNames: [], warnings };
  }

  return {
    index: {
      format: 1,
      title: { en: asNonEmptyString(marketplace.name, 'marketplace.name') },
      ...(marketplace.description === undefined
        ? {}
        : { description: { en: marketplace.description } }),
      metadata: {
        categories: Object.fromEntries(
          [...categories.entries()].map(([id, title]) => [
            id,
            { title: { en: title } },
          ]),
        ),
        labels: Object.fromEntries(
          [...labels.entries()].map(([id, title]) => [
            id,
            { title: { en: title } },
          ]),
        ),
        sortKeys: {},
      },
      plugins: entries,
    },
    pluginNames: included,
    warnings,
  };
}

/** Read a marker, tolerating absent/malformed JSON but rejecting unsafe paths. */
export function readGeneratedDshPackageJson(
  pluginDirectory: string,
): unknown | undefined {
  const path = resolveAuthorizedPath(authorizeExistingDirectory(pluginDirectory), 'package.json');
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as unknown;
  } catch {
    return undefined;
  }
}
