/** 用 JSON Schema 校验并给出可读错误，供标准包、marketplace.yaml 和 dsh.json 共用。 */

import { Ajv2020, type AnySchema, type ErrorObject } from 'ajv/dist/2020.js';

// verbose 让错误带上所在的 Schema：里面的 hint 是写给用户看的说明，代替 Ajv 的默认文案。
const ajv = new Ajv2020({ allErrors: true, strict: false, verbose: true });

/** 返回校验函数：结果是「位置: 原因」列表，空数组表示通过。 */
export function schemaValidator(schema: AnySchema): (value: unknown) => string[] {
  const validate = ajv.compile(schema);
  return (value) => (validate(value) ? [] : describe(validate.errors ?? []));
}

/** 登记带 `$id` 的 Schema，之后可以用 `$ref` 引用。 */
export function registerSchema(id: string, read: () => AnySchema): void {
  if (!ajv.getSchema(id)) ajv.addSchema(read());
}

function describe(errors: readonly ErrorObject[]): string[] {
  // 值不符合 anyOf 或 propertyNames 时，Ajv 还会把每个分支的细节各报一遍；if 只是转述。
  const summarized = new Set(errors.filter(isSummary).map(({ instancePath }) => instancePath));
  return [
    ...new Set(
      errors
        .filter(
          (error) =>
            error.keyword !== 'if' && (isSummary(error) || !summarized.has(error.instancePath)),
        )
        .map(describeError),
    ),
  ];
}

function isSummary({ keyword }: ErrorObject): boolean {
  return keyword === 'anyOf' || keyword === 'propertyNames';
}

function describeError({ instancePath, keyword, message, params, parentSchema }: ErrorObject): string {
  const place = instancePath.slice(1).replaceAll('/', '.');
  const at = place ? `${place}: ` : '';
  switch (keyword) {
    case 'additionalProperties':
      return `${at}不支持字段 "${String(params.additionalProperty)}"`;
    case 'required':
      return `${at}缺少字段 "${String(params.missingProperty)}"`;
    case 'propertyNames':
      return `${at}不能使用键名 "${String(params.propertyName)}"`;
    case 'const':
      return `${at}只能是 ${JSON.stringify(params.allowedValue)}`;
    case 'enum':
      return `${at}只能是 ${(params.allowedValues as unknown[]).join('、')} 之一`;
    case 'anyOf':
      return `${at}不是允许的写法`;
    case 'type':
      return `${at}类型应为 ${String(params.type)}`;
    case 'minItems':
      return `${at}至少要有 ${String(params.limit)} 项`;
    case 'minLength':
      return `${at}至少要有 ${String(params.limit)} 个字符`;
    case 'uniqueItems':
      return `${at}不能有重复的项`;
    default:
      return `${at}${(parentSchema as { hint?: string })?.hint ?? message ?? keyword}`;
  }
}
