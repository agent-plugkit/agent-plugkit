/** 解析器的报错、外部插件的内容和文件名可能带换行或控制字符，输出到终端前压成一行。 */
export function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, ' ');
}
