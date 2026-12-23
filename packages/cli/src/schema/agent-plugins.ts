/**
 * Agent Plugins 标准包的类型与校验。
 *
 * 结构约束以同目录下随包发布的官方 JSON Schema 为准；规范正文里 Schema 表达不了的语义
 * （路径越界、URL、文件是否存在等）由 application/load-plugin.ts 检查。
 */

import { readFileSync } from 'node:fs';
import { resource } from '../core/resources.js';
import { registerSchema, schemaValidator } from './json-schema.js';

export type SpecVersion = '1.0.0' | '1.1.0';
export type DocumentKind = 'plugin' | 'mcp' | 'hooks';

export const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export type Extensions = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

export interface PluginManifest {
  readonly $schema: string;
  readonly name: string;
  readonly version?: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly author?: { readonly name?: string; readonly email?: string; readonly url?: string };
  readonly homepage?: string;
  readonly repository?: string;
  readonly license?: string;
  readonly privacyPolicyUrl?: string;
  readonly termsOfServiceUrl?: string;
  readonly keywords?: readonly string[];
  readonly extensions?: Extensions;
}

export interface StdioServer {
  readonly type: 'stdio';
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly extensions?: Extensions;
}

export interface RemoteServer {
  readonly type: 'streamable-http' | 'sse';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly extensions?: Extensions;
}

export type McpServer = StdioServer | RemoteServer;
export type McpServers = Readonly<Record<string, McpServer>>;

export interface HookHandler {
  readonly command: string;
  readonly args?: readonly string[];
  readonly extensions?: Extensions;
}

export type Hooks = Readonly<Partial<Record<HookEvent, readonly HookHandler[]>>>;

/** 每个版本定义了哪些文件：hooks 从 1.1.0 起才有。 */
const DOCUMENTS: Readonly<Record<SpecVersion, readonly DocumentKind[]>> = {
  '1.0.0': ['plugin', 'mcp'],
  '1.1.0': ['plugin', 'mcp', 'hooks'],
};

/** Agent Skills 规范对 skill 名的要求，skill 名同时是目录名。 */
export const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(-[a-z0-9]+)*$/;

/** 1.1.0 只允许 assets/ 里放这样的图标。 */
export const ICON = /^assets\/icon\.[a-z0-9]+$/;

export function schemaId(kind: DocumentKind, version: SpecVersion): string {
  return `https://agent-plugins.org/schemas/${version}/${kind}.schema.json`;
}

/** 从 `$schema` 识别标准版本；不是受支持的标识时返回 undefined。 */
export function specVersionOf(kind: DocumentKind, value: unknown): SpecVersion | undefined {
  const id = (value as { $schema?: unknown } | null)?.$schema;
  return (Object.keys(DOCUMENTS) as SpecVersion[]).find(
    (version) => DOCUMENTS[version].includes(kind) && schemaId(kind, version) === id,
  );
}

const validators = new Map<string, (value: unknown) => string[]>();

/** 按官方 Schema 校验；给出 definition 时只按 `$defs` 里的那一项校验。 */
export function schemaErrors(
  kind: DocumentKind,
  version: SpecVersion,
  value: unknown,
  definition?: string,
): string[] {
  const id = schemaId(kind, version);
  const reference = definition ? `${id}#/$defs/${definition}` : id;
  let validate = validators.get(reference);
  if (!validate) {
    const file = resource(`agent-plugins/${version}/${kind}.schema.json`);
    registerSchema(id, () => JSON.parse(readFileSync(file, 'utf8')) as object);
    validate = schemaValidator({ $ref: reference });
    validators.set(reference, validate);
  }
  return validate(value);
}
