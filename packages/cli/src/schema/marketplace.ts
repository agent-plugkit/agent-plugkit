/** marketplace.yaml 的类型与结构校验。 */

import { schemaValidator } from './json-schema.js';

export const CLIENTS = ['claude', 'codex', 'cursor', 'grok', 'copilot', 'dsh'] as const;
export type ClientId = (typeof CLIENTS)[number];

export interface MarketplaceEntry {
  /** 仓库内路径（`./…` 或 `.`），或 Git 仓库地址。 */
  readonly source: string;
  /** Git 仓库里的插件目录，缺省为仓库根目录。 */
  readonly path?: string;
  /** 跟随的分支或标签，缺省为默认分支；`update` 据此更新 sha。 */
  readonly ref?: string;
  /** 实际使用的提交，由 `update` 写入。 */
  readonly sha?: string;
  readonly category?: string;
  /** 面向哪些客户端，缺省为全部。 */
  readonly clients?: readonly ClientId[];
  /** 合并进对应客户端的索引条目。 */
  readonly index?: Readonly<Partial<Record<ClientId, Readonly<Record<string, unknown>>>>>;
}

export interface MarketplaceConfig {
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly owner?: { readonly name: string; readonly email?: string; readonly url?: string };
  readonly plugins: readonly MarketplaceEntry[];
}

const text = { type: 'string', pattern: '\\S', hint: '不能为空' };
const gitOnly = { not: {}, hint: '只用于 Git 来源' };
const relativePath = {
  type: 'string',
  pattern: '^(?!/)(?!.*(^|/)\\.\\.?(/|$))[^\\\\]+$',
  hint: '须为仓库内的相对路径，不含 . 或 ..',
};

export const marketplaceErrors = schemaValidator({
  type: 'object',
  required: ['name', 'plugins'],
  additionalProperties: false,
  properties: {
    name: {
      type: 'string',
      maxLength: 64,
      pattern: '^[a-z0-9]+(-[a-z0-9]+)*$',
      hint: '须为最长 64 个字符的小写字母、数字，用单个 - 连接',
    },
    displayName: text,
    description: text,
    owner: {
      type: 'object',
      required: ['name'],
      additionalProperties: false,
      properties: { name: text, email: text, url: text },
    },
    plugins: {
      type: 'array',
      items: {
        type: 'object',
        required: ['source'],
        additionalProperties: false,
        properties: {
          source: {
            type: 'string',
            pattern:
              '^(\\.|\\./.+|github:[\\w.-]+/[\\w.-]+|https://[^\\s@/?#]+/[^\\s?#]+|ssh://\\S+|git@[\\w.-]+:\\S+)$',
            hint: '须为 ./ 开头的仓库内路径、"."、github:owner/repo，或不含凭据的 HTTPS、SSH Git 地址',
          },
          path: relativePath,
          ref: { type: 'string', pattern: '^[^-\\s]\\S*$', hint: '须为分支、标签或提交' },
          sha: { type: 'string', pattern: '^[0-9a-f]{40}$', hint: '须为 40 位小写提交哈希' },
          category: text,
          clients: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: CLIENTS } },
          index: {
            type: 'object',
            additionalProperties: false,
            properties: Object.fromEntries(CLIENTS.map((client) => [client, { type: 'object' }])),
          },
        },
        if: { properties: { source: { pattern: '^\\.' } } },
        then: { properties: { path: gitOnly, ref: gitOnly, sha: gitOnly } },
      },
    },
  },
});
