/**
 * DSH install primitives for the `install-repo --agent dsh` target.
 *
 * DSH has no marketplace-registration CLI. Its documented package operation is
 * `dsh plugin --profile <name> add <spec>`, so this adapter treats the target's
 * registration phase as an explicit no-op and installs the requested bundles
 * during the plugin-install phase. This module owns process calls and result
 * mapping; terminal rendering stays in the command layer.
 */

import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import type {
  MarketplaceRegistrationSource,
  PluginInstallResult,
  RegistrationInvocation,
  TargetInspectionStatus,
} from '../application/marketplace-registration-contract.js';
import {
  systemProcessRunner,
  type ProcessResult,
  type ProcessRunner,
} from '../infrastructure/process-runner.js';
import {
  loadAllPlugins,
  resolveRepoContext,
} from '../utils/helpers.js';
import {
  buildDshBundleArtifacts,
  isGeneratedDshPackageJson,
} from './dsh.js';
import {
  authorizeExistingDirectory,
  resolveAuthorizedPath,
} from '../infrastructure/authorized-path.js';

export interface DshInstallRequest {
  readonly plugins: readonly string[];
  readonly profile: string;
  readonly commit?: string;
  readonly path?: string;
  readonly runner?: ProcessRunner;
  readonly signal?: AbortSignal;
  readonly onInvocation?: (invocation: RegistrationInvocation) => void;
}

export interface DshInspection {
  readonly status: TargetInspectionStatus;
  readonly message: string;
  readonly recovery: string;
}

interface DshTarget {
  readonly name: string;
  readonly spec: string;
  readonly preflight?: string;
}

const GIT_COMMIT = /^[0-9a-f]{40}$/u;
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._@+-]+$/u;
const DEFAULT_DSH_PROFILE = 'web';

class DshProblem extends Error {}
class DshInterrupted extends Error {
  readonly signal: NodeJS.Signals;

  constructor(signal: NodeJS.Signals) {
    super(`中断: ${signal}`);
    this.signal = signal;
  }
}

function profileOf(request: DshInstallRequest): string {
  const profile = request.profile.length > 0 ? request.profile : DEFAULT_DSH_PROFILE;
  if (
    profile === '.' ||
    profile === '..' ||
    profile === 'node_modules' ||
    profile.includes('/') ||
    profile.includes('\\')
  ) {
    throw new DshProblem(`DSH profile 名称无效: ${profile}`);
  }
  if (profile === 'desktop') {
    throw new DshProblem(
      'DSH 的 desktop profile 由 DSH Desktop 应用管理，CLI 不能修改；请使用 web 或自定义 profile。',
    );
  }
  return profile;
}

function safePackagePath(value: string): string {
  const normalized = value.replace(/^\.\//u, '').replace(/\/$/u, '');
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('\\') ||
    normalized.split('/').some(
      (segment) =>
        segment === '' ||
        segment === '.' ||
        segment === '..' ||
        !SAFE_PATH_SEGMENT.test(segment),
    )
  ) {
    throw new DshProblem(
      `DSH 包目录必须是安全的相对路径（允许字母、数字和 ._@+-）: ${value}`,
    );
  }
  return normalized;
}

function normalizeGitHttpsUrl(value: string): string {
  let normalized = value.trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(normalized)) {
    normalized = `https://github.com/${normalized}`;
  } else {
    const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(.+)$/u.exec(normalized);
    if (scp !== null) {
      normalized = `https://${scp[1]}/${scp[2]}`;
    } else if (normalized.startsWith('ssh://')) {
      const ssh = new URL(normalized);
      normalized = `https://${ssh.hostname}${ssh.pathname}`;
    }
  }
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new DshProblem(`Git 来源不是有效 URL: ${value}`);
  }
  if (url.protocol !== 'https:') {
    throw new DshProblem(
      'DSH Git 来源必须是 owner/repo 或 HTTPS Git URL；SSH 来源请手动运行 dsh plugin add。',
    );
  }
  if (
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.pathname.split('/').filter(Boolean).length < 2
  ) {
    throw new DshProblem(
      `Git 来源必须是无凭据、无 query/fragment 的 HTTPS 仓库 URL: ${value}`,
    );
  }
  return `${url.origin}${url.pathname}`.replace(/\.git$/u, '').replace(/\/$/u, '');
}

function gitSpec(
  httpsUrl: string,
  commit: string,
  packagePath: string,
): string {
  const repository = httpsUrl.endsWith('.git')
    ? httpsUrl
    : `${httpsUrl}.git`;
  return `git+${repository}#${commit}&path:/${packagePath}`;
}

async function resolveGitCommit(
  runner: ProcessRunner,
  httpsUrl: string,
  explicit: string | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (explicit !== undefined) {
    if (!GIT_COMMIT.test(explicit)) {
      throw new DshProblem(
        `--dsh-commit 必须是 40 位小写十六进制 commit: ${explicit}`,
      );
    }
    return explicit;
  }
  const result = await runner.run({
    executable: 'git',
    args: ['ls-remote', httpsUrl, 'HEAD'],
    captureOutput: true,
    ...(signal === undefined ? {} : { signal }),
  });
  if (result.status === 'interrupted') {
    throw new DshInterrupted(result.signal);
  }
  if (result.status === 'missing') {
    throw new DshProblem(
      '未找到 git CLI；请安装 git，或传入 --dsh-commit <sha> 跳过 ls-remote。',
    );
  }
  if (result.status === 'failed') {
    throw new DshProblem(
      `无法解析 Git HEAD: ${result.stderr || result.stdout || result.message}`,
    );
  }
  const match = /^([0-9a-f]{40})\s+HEAD$/mu.exec(result.stdout);
  if (match === null || match[1] === undefined) {
    throw new DshProblem(
      `git ls-remote 没有返回 HEAD commit: ${result.stdout.trim() || '(empty)'}`,
    );
  }
  return match[1];
}

function preflightBundle(
  config: Parameters<typeof buildDshBundleArtifacts>[0],
  dir: string,
): string | undefined {
  let bundle: ReturnType<typeof buildDshBundleArtifacts>;
  try {
    bundle = buildDshBundleArtifacts(config, dir);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (bundle === null) {
    return '插件没有声明 platform.dsh；请先运行 agent-plugkit build。';
  }
  const authorization = authorizeExistingDirectory(dir);
  const packagePath = resolveAuthorizedPath(authorization, 'package.json');
  if (!existsSync(packagePath)) {
    return '缺少生成的 package.json；请先运行 agent-plugkit build。';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packagePath, 'utf-8')) as unknown;
  } catch {
    return 'package.json 不是有效 JSON；请重新运行 agent-plugkit build。';
  }
  if (!isGeneratedDshPackageJson(parsed)) {
    return 'package.json 不是 agent-plugkit 生成的 DSH bundle；请重新运行 build。';
  }
  if (!isDeepStrictEqual(parsed, bundle.packageJson)) {
    return 'DSH package.json 与当前 plugin.yaml 不一致；请重新运行 agent-plugkit build。';
  }
  const patchPath = resolveAuthorizedPath(authorization, bundle.patchRelativePath);
  if (!existsSync(patchPath)) {
    return '缺少 DSH bundle patch；请重新运行 agent-plugkit build。';
  }
  if (readFileSync(patchPath, 'utf-8') !== bundle.patch) {
    return 'DSH bundle patch 与当前 plugin.yaml 不一致；请重新运行 agent-plugkit build。';
  }
  if (bundle.skillProvider !== undefined) {
    const providerPath = resolveAuthorizedPath(authorization, bundle.skillProvider.relativePath);
    const manifestPath = resolveAuthorizedPath(authorization, bundle.skillProvider.manifestRelativePath);
    if (
      !existsSync(providerPath) ||
      readFileSync(providerPath, 'utf-8') !==
        bundle.skillProvider.source
    ) {
      return 'DSH skill provider 缺失或与当前声明不一致；请重新运行 agent-plugkit build。';
    }
    if (
      !existsSync(manifestPath) ||
      readFileSync(
        manifestPath,
        'utf-8',
      ) !== bundle.skillProvider.manifest
    ) {
      return 'DSH skill manifest 缺失或与当前声明不一致；请重新运行 agent-plugkit build。';
    }
  }
  return undefined;
}

function localTargets(
  sourcePath: string,
  request: DshInstallRequest,
): DshTarget[] {
  if (request.commit !== undefined || request.path !== undefined) {
    throw new DshProblem(
      '--dsh-commit 与 --dsh-path 只适用于 Git 来源；本地来源请直接传入已 build 的插件目录。',
    );
  }
  const context = resolveRepoContext(sourcePath);
  const dshPlugins = loadAllPlugins(context).filter(
    ({ config }) => config.platform?.dsh !== undefined,
  );
  const requested = [...new Set(request.plugins)];
  const selected = dshPlugins.filter(
    ({ name, config }) =>
      requested.includes(name) || requested.includes(config.name),
  );
  const found = new Set(
    selected.flatMap(({ name, config }) => [name, config.name]),
  );
  const missing = requested.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new DshProblem(
      `没有找到带 platform.dsh 的插件: ${missing.join(', ')}`,
    );
  }
  if (selected.length === 0) {
    throw new DshProblem('当前 marketplace 没有声明 platform.dsh 的插件。');
  }
  return selected.map(({ name, dir, config }) => ({
    name: config.name,
    spec: resolve(dir),
    preflight: preflightBundle(config, dir),
  }));
}

async function gitTargets(
  source: MarketplaceRegistrationSource,
  request: DshInstallRequest,
  runner: ProcessRunner,
): Promise<DshTarget[]> {
  if (request.plugins.length === 0) {
    throw new DshProblem('Git 来源必须用 --plugin 指定至少一个插件。');
  }
  if (request.path !== undefined && request.plugins.length > 1) {
    throw new DshProblem('--dsh-path 只能与单个 --plugin 一起使用。');
  }
  const httpsUrl = normalizeGitHttpsUrl(source.displayValue);
  const commit = await resolveGitCommit(
    runner,
    httpsUrl,
    request.commit,
    request.signal,
  );
  return request.plugins.map((name) => ({
    name,
    spec: gitSpec(
      httpsUrl,
      commit,
      request.path === undefined
        ? safePackagePath(`plugins/${name}`)
        : safePackagePath(request.path),
    ),
  }));
}

function pluginResult(
  plugin: string,
  status: PluginInstallResult['status'],
  message: string,
  invocation?: RegistrationInvocation,
): PluginInstallResult {
  return {
    id: 'dsh',
    label: 'DSH',
    plugin,
    status,
    message,
    ...(invocation === undefined ? {} : { invocation }),
  };
}

function failureMessage(result: ProcessResult): string {
  if (result.status === 'failed') {
    const detail = `${result.stderr || result.stdout || result.message}`.trim();
    return detail.length > 500 ? `${detail.slice(0, 500)}…` : detail;
  }
  return '未知错误';
}

/**
 * Inspect whether the DSH target can install the requested bundles. With no
 * `--plugin` there is no registration primitive to run, so the target is
 * explicitly manual-required rather than pretending the market was added.
 */
export async function inspectDshInstall(
  source: MarketplaceRegistrationSource,
  request: DshInstallRequest,
): Promise<DshInspection> {
  if (request.plugins.length === 0) {
    return {
      status: 'manual-required',
      message:
        'DSH 没有市场注册 CLI；未指定 --plugin 时不会安装 bundle。',
      recovery:
        '在 DSH Web 的 Custom plugin markets 添加该仓库的 dsh-market.json（需启用 experimental plugin market bundle），或用 --plugin 指定要安装的 bundle。',
    };
  }
  try {
    const profile = profileOf(request);
    const runner = request.runner ?? systemProcessRunner;
    const version = await runner.run({
      executable: 'dsh',
      args: ['--version'],
      captureOutput: true,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    if (version.status === 'missing') {
      return {
        status: 'missing-cli',
        message: '未找到 dsh CLI。',
        recovery: '安装 DSH CLI，或手动在 DSH Web 的 Custom plugin markets 添加索引。',
      };
    }
    if (version.status === 'interrupted') {
      return {
        status: 'interrupted',
        message: `DSH 探测被 ${version.signal} 中断。`,
        recovery: '重新运行命令。',
      };
    }
    if (version.status === 'failed') {
      return {
        status: 'failed',
        message: `dsh --version 失败: ${failureMessage(version)}`,
        recovery: '检查 DSH CLI 安装后重试。',
      };
    }
    if (source.kind === 'local') {
      const targets = localTargets(source.localPath, request);
      const invalid = targets.find((target) => target.preflight !== undefined);
      if (invalid !== undefined) {
        return {
          status: 'failed',
          message: `${invalid.name}: ${invalid.preflight}`,
          recovery: '先运行 agent-plugkit build，再重试安装。',
        };
      }
      return {
        status: 'ready',
        message: `将安装 ${String(targets.length)} 个 bundle 到 DSH profile "${profile}"（DSH 无市场注册步骤）。`,
        recovery: '检查 DSH profile 与 build 生成物后重试。',
      };
    }
    normalizeGitHttpsUrl(source.displayValue);
    if (request.commit !== undefined && !GIT_COMMIT.test(request.commit)) {
      return {
        status: 'failed',
        message: `--dsh-commit 必须是 40 位小写十六进制 commit: ${request.commit}`,
        recovery: '改为完整 commit SHA 后重试。',
      };
    }
    if (request.path !== undefined && request.plugins.length > 1) {
      return {
        status: 'failed',
        message: '--dsh-path 只能与单个 --plugin 一起使用。',
        recovery: '移除 --dsh-path，或只安装一个插件。',
      };
    }
    if (request.commit === undefined) {
      const git = await runner.run({
        executable: 'git',
        args: ['--version'],
        captureOutput: true,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      if (git.status === 'missing') {
        return {
          status: 'failed',
          message: '未找到 git CLI。',
          recovery: '安装 git，或传入 --dsh-commit <sha> 跳过 ls-remote。',
        };
      }
      if (git.status === 'interrupted') {
        return {
          status: 'interrupted',
          message: `git 探测被 ${git.signal} 中断。`,
          recovery: '重新运行命令。',
        };
      }
      if (git.status === 'failed') {
        return {
          status: 'failed',
          message: `git --version 失败: ${failureMessage(git)}`,
          recovery: '检查 git 安装后重试。',
        };
      }
    }
    return {
      status: 'ready',
      message: `将安装 ${String(request.plugins.length)} 个 Git bundle 到 DSH profile "${profile}"（DSH 无市场注册步骤）。`,
      recovery: '检查 Git 来源、commit 与 DSH profile 后重试。',
    };
  } catch (error) {
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
      recovery: '检查 DSH profile、来源与 build 生成物后重试。',
    };
  }
}

/**
 * Install the requested bundles through `dsh plugin --profile <name> add`.
 * Every requested plugin gets one result; failures do not stop later plugins.
 */
export async function installDshPlugins(
  source: MarketplaceRegistrationSource,
  request: DshInstallRequest,
): Promise<PluginInstallResult[]> {
  const runner = request.runner ?? systemProcessRunner;
  let profile: string;
  try {
    profile = profileOf(request);
  } catch (error) {
    if (error instanceof DshInterrupted) {
      return request.plugins.map((plugin) =>
        pluginResult(
          plugin,
          'interrupted',
          `因 ${error.signal} 中断未安装 ${plugin}。`,
        ),
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return request.plugins.map((plugin) =>
      pluginResult(plugin, 'failed', `插件 ${plugin}: ${message}`),
    );
  }
  let targets: DshTarget[];
  try {
    targets =
      source.kind === 'local'
        ? localTargets(source.localPath, request)
        : await gitTargets(source, request, runner);
  } catch (error) {
    if (error instanceof DshInterrupted) {
      return request.plugins.map((plugin) =>
        pluginResult(
          plugin,
          'interrupted',
          `因 ${error.signal} 中断未安装 ${plugin}。`,
        ),
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return request.plugins.map((plugin) =>
      pluginResult(plugin, 'failed', `插件 ${plugin}: ${message}`),
    );
  }

  const results: PluginInstallResult[] = [];
  for (const [index, target] of targets.entries()) {
    if (request.signal?.aborted) {
      for (const remaining of targets.slice(index)) {
        results.push(
          pluginResult(
            remaining.name,
            'interrupted',
            `因用户中断未安装 ${remaining.name}。`,
          ),
        );
      }
      break;
    }
    if (target.preflight !== undefined) {
      results.push(
        pluginResult(
          target.name,
          'failed',
          `插件 ${target.name}: ${target.preflight}`,
        ),
      );
      continue;
    }
    const invocation: RegistrationInvocation = {
      executable: 'dsh',
      args: ['plugin', '--profile', profile, 'add', target.spec],
    };
    request.onInvocation?.(invocation);
    const result = await runner.run({
      executable: invocation.executable,
      args: invocation.args,
      captureOutput: true,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    if (result.status === 'completed') {
      results.push(
        pluginResult(
          target.name,
          'completed',
          `插件 ${target.name} 已安装并加入 DSH profile 的 bundle 列表。`,
          invocation,
        ),
      );
      continue;
    }
    if (result.status === 'missing') {
      results.push(
        pluginResult(
          target.name,
          'missing-cli',
          `未找到 dsh CLI；未安装 ${target.name}。`,
          invocation,
        ),
      );
      for (const remaining of targets.slice(index + 1)) {
        results.push(
          pluginResult(
            remaining.name,
            'missing-cli',
            `未找到 dsh CLI；未安装 ${remaining.name}。`,
          ),
        );
      }
      break;
    }
    if (result.status === 'interrupted') {
      results.push(
        pluginResult(
          target.name,
          'interrupted',
          `插件 ${target.name} 安装被 ${result.signal} 中断。`,
          invocation,
        ),
      );
      for (const remaining of targets.slice(index + 1)) {
        results.push(
          pluginResult(
            remaining.name,
            'interrupted',
            `因用户中断未安装 ${remaining.name}。`,
          ),
        );
      }
      break;
    }
    results.push(
      pluginResult(
        target.name,
        'failed',
        `插件 ${target.name} 安装失败: ${failureMessage(result) || 'dsh plugin add 失败。'}`,
        invocation,
      ),
    );
  }
  return results;
}
