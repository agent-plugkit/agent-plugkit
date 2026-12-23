/** 随 CLI 分发的静态文件。从 src/ 和 dist/ 到 resources/ 的相对位置相同。 */
export function resource(path: string): URL {
  return new URL(`../../resources/${path}`, import.meta.url);
}
