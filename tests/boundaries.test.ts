import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { RULES, violations } from './importRules.ts';

/** The UI and the future solver must never import anything that holds secrets. */
test('client, solver and shared code import only what they are allowed to', () => {
  for (const folder of Object.keys(RULES)) {
    const root = new URL(`../src/${folder}/`, import.meta.url);
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
      assert.deepEqual(violations(`${folder}/${file}`, readFileSync(new URL(file, root), 'utf8')), [], `${folder}/${file}`);
    }
  }
});

test('the boundary check catches every spelling of a forbidden import', () => {
  const forbidden = [
    "import { Session } from '../engine/session.ts';",
    "import { Session } from '../../src/engine/session.ts';",
    "import x from '../engine';",
    "export * from '../server/app.ts';",
    "import '../engine/session.ts';",
    "await import(`../engine/session.ts`);",
    "await import(`../${name}/session.ts`);",
    "await import(path);",
    "require('../engine/session.ts');",
    "import words from '../../data/answers.txt?raw';",
    "import { readFileSync } from 'node:fs';",
    "import.meta.glob('../engine/*.ts');",
  ];
  for (const source of forbidden) assert.notDeepEqual(violations('solver/x.ts', source), [], source);
  const allowed = "// see from '../engine'\nimport type { GameApi } from '../shared/api.ts';\nimport './local.ts';";
  assert.deepEqual(violations('solver/x.ts', allowed), []);
});

/** Solver code runs only in the sandboxed process, never inside the server that holds the secrets. */
test('server side code never imports solver code', () => {
  const importsSolver = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"`][^'"`\n]*\/solver\//;
  assert.match("import x from '../solver/types.ts';", importsSolver);
  for (const folder of ['engine', 'server', 'jobs']) {
    const root = new URL(`../src/${folder}/`, import.meta.url);
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts')) continue;
      assert.doesNotMatch(readFileSync(new URL(file, root), 'utf8'), importsSolver, `${folder}/${file}`);
    }
  }
});
