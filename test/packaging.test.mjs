import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const packagedPaths = new Set(packageJson.build?.files || []);

test('electron package includes every runtime resource tree', () => {
  for (const required of ['src/**/*', 'agents/**/*', 'capabilities/**/*']) {
    assert.ok(packagedPaths.has(required), `electron-builder files must include ${required}`);
  }
});

test('electron package includes the Multi-Chat operating documentation', () => {
  assert.ok(packagedPaths.has('docs/**/*'));
});

test('electron package excludes backup files from production bundles', () => {
  assert.ok(packagedPaths.has('!**/*.bak'));
});
