#!/usr/bin/env node

/**
 * agent-plugkit CLI — 把标准 Agent Plugins 插件发布成各客户端都能用的市场
 *
 *   agent-plugkit init [name]       新建市场
 *   agent-plugkit new <name>        新建插件并登记到市场
 *   agent-plugkit validate [path]   检查市场或单个插件
 *   agent-plugkit build             生成各客户端的适配包和市场索引
 *   agent-plugkit update [name]     更新外部插件锁定的提交
 *   agent-plugkit install <source>  把市场注册到客户端，可同时安装插件
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import chalk from 'chalk';
import { Command, type Option } from 'commander';
import { runBuild } from './commands/build.js';
import { runInit } from './commands/init.js';
import { runInstall } from './commands/install.js';
import { runNew } from './commands/new.js';
import { runUpdate } from './commands/update.js';
import { runValidate } from './commands/validate.js';
import { isCommandError } from './core/errors.js';

const program = new Command();

/** 命令行里写的相对路径。通过 npm script 运行时，INIT_CWD 才是用户所在的目录。 */
function fromCommandLine(path: string): string {
  return resolve(process.env.INIT_CWD || process.cwd(), path);
}

/** 没有 --root 时从工作目录开始：npm script 的工作目录就是市场仓库，与用户在哪里执行无关。 */
function rootOption(): string {
  const { root } = program.opts<{ root?: string }>();
  return root === undefined ? process.cwd() : fromCommandLine(root);
}

function readPackageVersion(): string {
  const file = new URL('../package.json', import.meta.url);
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
}

const helpTitleMap: Record<string, string> = {
  'Usage:': '用法:',
  'Arguments:': '参数:',
  'Options:': '选项:',
  'Global Options:': '全局选项:',
  'Commands:': '命令:',
};

function formatOptionDescription(option: Option): string {
  const extraInfo: string[] = [];

  if (option.argChoices) {
    extraInfo.push(
      `可选值: ${option.argChoices.map((choice) => JSON.stringify(choice)).join(', ')}`,
    );
  }

  if (option.defaultValue !== undefined) {
    const showDefault =
      option.required ||
      option.optional ||
      (option.isBoolean() && typeof option.defaultValue === 'boolean');
    if (showDefault) {
      extraInfo.push(`默认值: ${option.defaultValueDescription || JSON.stringify(option.defaultValue)}`);
    }
  }

  if (option.presetArg !== undefined && option.optional) {
    extraInfo.push(`预设值: ${JSON.stringify(option.presetArg)}`);
  }

  if (option.envVar !== undefined) {
    extraInfo.push(`环境变量: ${option.envVar}`);
  }

  return extraInfo.length > 0 ? `${option.description} (${extraInfo.join(', ')})` : option.description;
}

program
  .name('agent-plugkit')
  .description('把标准 Agent Plugins 插件发布成各客户端都能用的市场')
  .version(readPackageVersion(), '-V, --version', '显示版本号')
  .helpOption('-h, --help', '显示帮助')
  .addHelpCommand('help [command]', '显示指定命令的帮助')
  .configureHelp({
    optionDescription: formatOptionDescription,
    styleTitle: (title) => helpTitleMap[title] || title,
  })
  .option('--root <dir>', '从这个目录开始向上查找 marketplace.yaml；默认为当前目录');

program
  .command('init [name]')
  .description('新建市场：marketplace.yaml 和官方 plugkit 插件')
  .option('--owner <name>', '市场的所有者，写进各客户端的索引')
  .option('--no-plugkit', '不带官方 plugkit 插件')
  .action((name: string | undefined, options: { owner?: string; plugkit: boolean }) =>
    runInit(name, { ...options, root: rootOption() }),
  );

program
  .command('new <name>')
  .description('在 plugins/ 下新建标准插件，并登记到 marketplace.yaml')
  .option('--hooks', '同时生成 hooks.json 示例')
  .action((name: string, options: { hooks?: boolean }) =>
    runNew(name, { ...options, root: rootOption() }),
  );

program
  .command('validate [path]')
  .description('检查市场；path 指向插件目录时只检查那个插件')
  .action((path: string | undefined) =>
    runValidate(path && fromCommandLine(path), { root: rootOption() }),
  );

program
  .command('build')
  .description('生成各客户端的适配包和市场索引')
  .option('--check', '只检查生成的文件是否最新，不写入；过期时退出码为 1')
  .action((options: { check?: boolean }) => runBuild({ ...options, root: rootOption() }));

program
  .command('update [name]')
  .description('把外部插件锁定到所跟随分支或标签的最新提交')
  .action((name: string | undefined) => runUpdate(name, { root: rootOption() }));

program
  .command('install <source>')
  .description('把已就绪的 marketplace 交付到所选 agent，可用 --plugin 同时安装插件')
  .option(
    '--agent <agent>',
    '目标 agent，可重复: claude, codex, grok, copilot, vscode, cursor, dsh',
    (value: string, previous: string[]) => [...previous, value],
    [],
  )
  .option('--all', '选择全部七个 agent（Cursor/无 --plugin 的 DSH 仍需手工处理）')
  .option('--dsh-profile <name>', 'DSH profile 名称', 'web')
  .option('--dsh-commit <sha>', 'DSH Git 来源的 40 位 commit')
  .option('--dsh-path <dir>', 'DSH Git 来源中单个插件的包目录；默认 generated/dsh/<plugin>')
  .option(
    '--plugin <name>',
    '目标处理后通过 agent 自身 CLI 安装插件，可重复（claude、codex、dsh）',
    (value: string, previous: string[]) => [...previous, value],
    [],
  )
  .action(
    async (
      source: string,
      options: {
        agent: string[];
        all: boolean;
        plugin: string[];
        dshProfile?: string;
        dshCommit?: string;
        dshPath?: string;
      },
    ) => {
      const result = await runInstall(source, options);
      process.exitCode = result.exitCode;
    },
  );

try {
  await program.parseAsync();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(chalk.red(`✗ ${message}`));
  process.exit(isCommandError(err) ? err.exitCode : 1);
}
