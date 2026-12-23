// Offers this bundle's Agent Skills to DSH. Shipped by agent-plugkit; do not edit.
// skill-manifest.json next to this file holds the metadata; skill bodies are read when used.

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const { provider, skills } = JSON.parse(
  readFileSync(new URL('./skill-manifest.json', import.meta.url), 'utf8'),
);

export const name = provider;
export const inject = ['skills'];

export function apply(ctx) {
  ctx.skills.registerProvider(() => ({
    name: provider,
    list: async () => skills.map(candidate),
    get: async (skill) => ({
      ...skill,
      content: await readFile(new URL(skill.locator), 'utf8'),
    }),
  }));
}

function candidate({ name, description, invocation }) {
  const directory = new URL(`../skills/${name}/`, import.meta.url);
  return {
    name,
    description,
    invocation,
    provider,
    source: 'bundled',
    rank: 600, // DSH's precedence for skills that ship inside a package
    resourceBase: { kind: 'directory', path: fileURLToPath(directory) },
    locator: new URL('SKILL.md', directory).href,
  };
}
