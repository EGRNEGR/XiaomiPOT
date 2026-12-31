import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TGCLOUD_DIR = path.resolve(__dirname, '..', 'tgcloud');

function walkJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const FORBIDDEN_PATTERNS = [
  { name: 'Buffer', re: /\bBuffer\b/ },
  { name: 'process.env', re: /\bprocess\.env\b/ },
  { name: 'new URL', re: /\bnew\s+URL\s*\(/ },
  { name: 'URLSearchParams', re: /\bURLSearchParams\b/ },
  { name: 'atob/btoa', re: /\b(?:atob|btoa)\s*\(/ },
  { name: 'AbortController', re: /\bAbortController\b/ },
  { name: 'setTimeout/setInterval', re: /\b(?:setTimeout|setInterval)\s*\(/ },
  { name: 'sdk.secrets', re: /\bsdk\.secrets\b/ },
  { name: 'node: import', re: /from\s+['"]node:/ },
  { name: 'fs/path import', re: /from\s+['"](?:fs|path)['"]/ },
  { name: '.references()', re: /\.references\s*\(/ },
  { name: 'foreignKey()', re: /\bforeignKey\s*\(/ },
  { name: 'dynamic import()', re: /\bimport\s*\(/ },
  { name: 'Reply Keyboard is_persistent', re: /\bis_persistent\b/ },
  { name: 'Reply Keyboard resize_keyboard', re: /\bresize_keyboard\b/ },
  { name: 'middle dot (U+00B7)', re: /\u00b7/ },
];

test('tgcloud modules respect V8 isolate rules, .js imports, and UI typography', () => {
  const files = walkJs(TGCLOUD_DIR);
  assert.ok(files.length >= 8, `Expected at least 8 files, found ${files.length}`);

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(TGCLOUD_DIR, file);
    assert.ok(src.trim().length > 0, `Empty module file: ${rel}`);

    for (const rule of FORBIDDEN_PATTERNS) {
      assert.ok(!rule.re.test(src), `Forbidden pattern "${rule.name}" found in ${rel}`);
    }

    const importMatches = src.matchAll(/(?:from|import\()\s*['"](\.[^'"]+)['"]/g);
    for (const m of importMatches) {
      assert.ok(m[1].endsWith('.js'), `Relative import must end with .js in ${rel}: ${m[1]}`);
    }
  }

  // Ensure no empty files in handlers/.
  const handlersDir = path.join(TGCLOUD_DIR, 'handlers');
  for (const name of fs.readdirSync(handlersDir)) {
    const full = path.join(handlersDir, name);
    assert.ok(fs.statSync(full).size > 20, `Handler file looks empty: ${name}`);
  }
});
