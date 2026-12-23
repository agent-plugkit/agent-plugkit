/** new：在市场里新建一个标准插件，并登记到 marketplace.yaml。 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import chalk from 'chalk';
import {
  MARKETPLACE_FILE,
  editMarketplace,
  loadMarketplace,
  requireMarketplace,
} from '../application/load-marketplace.js';
import { CommandError } from '../core/errors.js';
import { SKILL_NAME, schemaId } from '../schema/agent-plugins.js';

export function runNew(name: string, { hooks = false, root }: { hooks?: boolean; root: string }): void {
  // 插件名同时用作第一个 skill 的名字，所以按更严的 skill 规则检查。
  if (!SKILL_NAME.test(name)) {
    throw new CommandError(`插件名 ${name} 无效：须为最长 64 个字符的小写字母、数字，用单个 - 连接`);
  }
  const directory = requireMarketplace(root);
  const { owner } = loadMarketplace(directory);
  const source = `./plugins/${name}`;
  if (existsSync(join(directory, source))) throw new CommandError(`${source} 已存在`);

  const files = pluginFiles(name, owner?.name, hooks);
  for (const [path, content] of Object.entries(files)) {
    const file = join(directory, source, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
  editMarketplace(directory, (document) => {
    document.addIn(['plugins'], document.createNode({ source }));
  });

  console.log(chalk.green(`✓ 已创建 ${source}，并登记到 ${MARKETPLACE_FILE}`));
  for (const path of Object.keys(files)) console.log(`  ${source}/${path}`);
}

/** 只含 Skills 和 MCP 的插件声明 1.0.0：Codex 不认 1.1.0，用不到 hooks 就没必要多生成一份副本。 */
function pluginFiles(
  name: string,
  author: string | undefined,
  hooks: boolean,
): Record<string, string | object> {
  const version = hooks ? '1.1.0' : '1.0.0';
  const files: Record<string, string | object> = {
    'plugin.json': {
      $schema: schemaId('plugin', version),
      name,
      version: '0.1.0',
      description: `TODO: 用一句话说明 ${name} 能做什么`,
      ...(author ? { author: { name: author } } : {}),
    },
    [`skills/${name}/SKILL.md`]: `---
name: ${name}
description: "TODO: 说明这个 skill 做什么，以及什么时候使用"
---

# ${name}

TODO: 写给 agent 的步骤。
`,
  };
  if (!hooks) return files;
  return {
    ...files,
    'hooks.json': {
      $schema: schemaId('hooks', version),
      hooks: { SessionStart: [{ command: 'node', args: ['hooks/session-start.mjs'] }] },
    },
    'hooks/session-start.mjs': `// 标准输入是事件的 JSON，标准输出是给 agent 的结果；没有要说的就什么都不输出。
process.stdout.write(JSON.stringify({ additional_context: 'TODO: 会话开始时要告诉 agent 的内容' }));
`,
  };
}
