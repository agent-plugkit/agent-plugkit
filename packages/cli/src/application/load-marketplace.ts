/** 查找、读取和修改 marketplace.yaml。 */

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isSeq, parse, parseDocument, type Document } from 'yaml';
import { CommandError } from '../core/errors.js';
import { marketplaceErrors, type MarketplaceConfig } from '../schema/marketplace.js';

export const MARKETPLACE_FILE = 'marketplace.yaml';

/** 从 start 开始逐级向上找包含 marketplace.yaml 的目录。 */
export function findMarketplace(start: string): string | undefined {
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    if (existsSync(join(directory, MARKETPLACE_FILE))) return directory;
    if (directory === dirname(directory)) return undefined;
  }
}

export function requireMarketplace(start: string): string {
  const root = findMarketplace(start);
  if (!root) {
    throw new CommandError(
      `在 ${resolve(start)} 及其上级目录中没有找到 ${MARKETPLACE_FILE}；用 agent-plugkit init 创建市场`,
    );
  }
  return realpathSync.native(root);
}

export function loadMarketplace(root: string): MarketplaceConfig {
  let config: unknown;
  try {
    config = parse(readFileSync(join(root, MARKETPLACE_FILE), 'utf8'));
  } catch (error) {
    throw new CommandError(`${MARKETPLACE_FILE} 不是合法的 YAML：${(error as Error).message}`);
  }
  const errors = marketplaceErrors(config);
  if (errors.length > 0) {
    throw new CommandError([`${MARKETPLACE_FILE} 有错误：`, ...errors].join('\n  '));
  }
  return config as MarketplaceConfig;
}

/** 修改 marketplace.yaml，保留注释、顺序和列表缩进。 */
export function editMarketplace(root: string, edit: (document: Document) => void): void {
  const path = join(root, MARKETPLACE_FILE);
  const text = readFileSync(path, 'utf8');
  const document = parseDocument(text);
  const plugins = document.get('plugins');
  if (isSeq(plugins) && plugins.items.length === 0) plugins.flow = false; // `plugins: []`
  edit(document);
  writeFileSync(path, document.toString({ lineWidth: 0, indentSeq: !/^- /m.test(text) }));
}
