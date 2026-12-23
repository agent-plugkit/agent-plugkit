/** 扩展目录里 dsh.json 的类型与结构校验。插件带这份文件才会生成 DSH bundle。 */

import semver from 'semver';
import { schemaValidator } from './json-schema.js';

/** 本地化文本，键是小写语言标识，`en` 必填。 */
export type DshText = Readonly<Record<string, string>> & { readonly en: string };

export type DshSource =
  | { readonly type: 'npm'; readonly registry?: string }
  | { readonly type: 'git'; readonly url: string; readonly commit: string; readonly path?: string };

export interface DshConfig {
  /** npm 包名，缺省为插件名。 */
  readonly package?: string;
  readonly title?: DshText;
  readonly description?: DshText;
  /** 插件内的文件、HTTPS 地址，或 base64 data URL；缺省为标准包的图标。 */
  readonly icon?: string;
  readonly labels?: readonly string[];
  readonly engines: { readonly dsh: string };
  /** 已发布的版本；没有它只生成 bundle，不写进 dsh-market.json。 */
  readonly release?: { readonly source: DshSource; readonly publishTimestamp: number };
}

const text = { type: 'string', pattern: '\\S', hint: '不能为空' };
const localized = {
  type: 'object',
  required: ['en'],
  propertyNames: { pattern: '^[a-z]{2,8}(-[a-z0-9]{1,8})*$' },
  additionalProperties: text,
};

const structureErrors = schemaValidator({
  type: 'object',
  required: ['engines'],
  additionalProperties: false,
  properties: {
    package: {
      type: 'string',
      maxLength: 214,
      pattern: '^(@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$',
      hint: '不是合法的 npm 包名',
    },
    title: localized,
    description: localized,
    icon: {
      type: 'string',
      pattern:
        '^(data:image/(svg\\+xml|png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}|https://\\S+|(?!data:|[a-z]+://)[^\\\\]*\\S)$',
      hint: '须为插件内的文件、https 地址，或 SVG、PNG、JPEG、WebP 的 base64 data URL',
    },
    labels: { type: 'array', uniqueItems: true, items: text },
    engines: {
      type: 'object',
      required: ['dsh'],
      additionalProperties: false,
      properties: { dsh: text },
    },
    release: {
      type: 'object',
      required: ['source', 'publishTimestamp'],
      additionalProperties: false,
      properties: {
        source: {
          type: 'object',
          required: ['type'],
          properties: { type: { enum: ['npm', 'git'] } },
          if: { properties: { type: { const: 'git' } } },
          then: {
            required: ['url', 'commit'],
            additionalProperties: false,
            properties: {
              type: true,
              url: {
                type: 'string',
                pattern: '^https://(?!.*\\.(tgz|tar\\.gz)$)[^/@?#]+(/[^/?#]+){2,}$',
                hint: '须为不含凭据和参数的 HTTPS 仓库地址',
              },
              commit: {
                type: 'string',
                pattern: '^[0-9a-f]{40}$',
                hint: '须为 40 位小写提交哈希',
              },
              path: {
                type: 'string',
                pattern: '^(?!.*(^|/)\\.\\.?(/|$))[A-Za-z0-9._@+-]+(/[A-Za-z0-9._@+-]+)*$',
                hint: '须为仓库内的相对路径',
              },
            },
          },
          else: {
            additionalProperties: false,
            properties: {
              type: true,
              registry: { type: 'string', pattern: '^https?://[^@?#]+$', hint: '须为 HTTP(S) 地址' },
            },
          },
        },
        publishTimestamp: {
          type: 'integer',
          minimum: 0,
          exclusiveMaximum: 100_000_000_000,
          hint: '须为 Unix 秒',
        },
      },
    },
  },
});

export function dshErrors(value: unknown): string[] {
  const errors = structureErrors(value);
  if (errors.length === 0 && semver.validRange((value as DshConfig).engines.dsh) === null) {
    errors.push('engines.dsh: 不是合法的版本范围');
  }
  return errors;
}
