/** 合并 JSON 配置，以及把扩展目录里某个客户端的内容叠到它的适配包上。 */

import { CommandError } from '../core/errors.js';
import { jsonFile, type FileEntry, type FileTree } from '../infrastructure/file-tree.js';

type Json = Record<string, unknown>;

/** layer 里的文件叠到 base 上：同名 JSON 按键合并，其余整个替换。origin 是 layer 在源包里的位置。 */
export function applyOverlay(base: FileTree, layer: FileTree, origin: string): FileTree {
  const result = new Map(base);
  for (const [path, entry] of layer) {
    const below = readObject(base.get(path));
    const above = below && parseJson(entry);
    if (below && above === undefined) {
      throw new CommandError(`${origin}/${path} 不是合法的 JSON，没法与生成的内容合并`);
    }
    result.set(path, below && isObject(above) ? jsonFile(merge(below, above)) : entry);
  }
  return result;
}

/**
 * 按键合并，above 优先，数组整体替换。只有 `hooks` 下面每个事件的列表是接在后面：
 * 先跑 below 的，再跑 above 的。
 */
export function merge(below: Json, above: Json, inHooks = false): Json {
  const result: Json = { ...below };
  for (const [key, value] of Object.entries(above)) {
    const current = below[key];
    const hooks = inHooks || key === 'hooks';
    if (isObject(current) && isObject(value)) result[key] = merge(current, value, hooks);
    else if (hooks && Array.isArray(current) && Array.isArray(value)) result[key] = [...current, ...value];
    else result[key] = value;
  }
  return result;
}

/** 读出一个 JSON 对象；文件不存在、不是合法的 JSON 或不是对象时没有结果。 */
export function readObject(entry: FileEntry | undefined): Json | undefined {
  const value = entry && parseJson(entry);
  return isObject(value) ? value : undefined;
}

function parseJson({ bytes }: FileEntry): unknown {
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
