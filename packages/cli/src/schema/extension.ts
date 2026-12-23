/** 本框架在标准之外定义的内容：扩展目录和写在 hook 上的提示。 */

import type { HookHandler } from './agent-plugins.js';
import { CLIENTS, type ClientId } from './marketplace.js';

/** 本框架的扩展命名空间：同时是扩展目录名和 `extensions` 里的键。 */
export const NAMESPACE = 'io.github.agent-plugkit';

/** 使用插件目录的客户端，在扩展目录里各有一个子目录。DSH 用的是 npm 形态的包，只有 dsh.json。 */
export type PackageClient = Exclude<ClientId, 'dsh'>;
export const PACKAGE_CLIENTS = CLIENTS.filter((client): client is PackageClient => client !== 'dsh');

/** 写在 handler 的 `extensions["io.github.agent-plugkit"]` 里的提示。 */
export interface HookHints {
  readonly timeout?: number;
  readonly statusMessage?: string;
}

export function hookHints(handler: HookHandler): HookHints {
  return handler.extensions?.[NAMESPACE] ?? {};
}
