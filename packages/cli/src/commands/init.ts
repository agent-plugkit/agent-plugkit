/** init：新建一个市场，默认带上官方的 plugkit 插件。 */

import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { stringify } from 'yaml';
import { MARKETPLACE_FILE } from '../application/load-marketplace.js';
import { CommandError } from '../core/errors.js';
import { resource } from '../core/resources.js';
import { marketplaceErrors, type MarketplaceConfig } from '../schema/marketplace.js';

export interface InitOptions {
  readonly owner?: string;
  readonly plugkit?: boolean;
  readonly root: string;
}

export function runInit(name: string | undefined, { owner, plugkit = true, root }: InitOptions): void {
  const directory = resolve(root);
  const file = join(directory, MARKETPLACE_FILE);
  if (existsSync(file)) throw new CommandError(`${file} 已存在`);

  const config: MarketplaceConfig = {
    name: name ?? marketplaceName(directory),
    ...(owner ? { owner: { name: owner } } : {}),
    plugins: plugkit ? [{ source: './plugins/plugkit', category: 'Tooling' }] : [],
  };
  const errors = marketplaceErrors(config);
  if (errors.length > 0) {
    const hint = name ? '' : '；目录名推导不出合适的名字，请写成 agent-plugkit init <name>';
    throw new CommandError(`${errors.join('；')}${hint}`);
  }

  mkdirSync(directory, { recursive: true });
  if (plugkit) {
    const target = join(directory, 'plugins/plugkit');
    if (existsSync(target)) console.log(chalk.yellow('  ⚠ plugins/plugkit 已存在，保留现有内容'));
    else cpSync(fileURLToPath(resource('plugkit')), target, { recursive: true });
  }
  writeFileSync(file, `# 改完后运行 agent-plugkit build 重新生成\n${stringify(config)}`);

  console.log(chalk.green(`✓ 已创建市场 ${config.name}：${file}`));
  console.log('  新建插件：agent-plugkit new <name>');
  console.log('  生成适配包和索引：agent-plugkit build');
}

function marketplaceName(directory: string): string {
  return basename(directory)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
