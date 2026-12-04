import { posix } from 'node:path';

/** What each folder under src/ may import: folders under src/, and bare packages. */
export const RULES: Record<string, { folders: string[]; packages: string[] }> = {
  client: { folders: ['client', 'shared'], packages: ['react', 'react-dom/client'] },
  solver: { folders: ['solver', 'shared'], packages: [] },
  shared: { folders: ['shared'], packages: [] },
};

const COMMENTS = /\/\*[\s\S]*?\*\/|(?<![:'"`])\/\/.*$/gm;
/** `from 'x'`, `import 'x'`, `import('x')`, `require('x')`; group 2 is the specifier. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"`])([^'"`\n]*)\1/g;
/** A dynamic load whose target cannot be read from the source. */
const COMPUTED = /\b(?:import|require)\s*\(\s*(?!['"`])|\bimport\.meta\.glob\b|\b(?:import|require)\s*\(\s*`[^`]*\$\{/;

/** `file` is relative to src/, e.g. "client/App.tsx". Returns the offending imports. */
export function violations(file: string, source: string): string[] {
  const rule = RULES[file.split('/')[0]!]!;
  const code = source.replace(COMMENTS, '');
  const bad: string[] = COMPUTED.test(code) ? ['computed import'] : [];
  for (const [, , specifier] of code.matchAll(SPECIFIER)) {
    if (specifier!.startsWith('.')) {
      const target = posix.join('src', posix.dirname(file), specifier!);
      const [root, folder] = target.split('/');
      if (root !== 'src' || !rule.folders.includes(folder!)) bad.push(specifier!);
    } else if (!rule.packages.includes(specifier!)) {
      bad.push(specifier!);
    }
  }
  return bad;
}
