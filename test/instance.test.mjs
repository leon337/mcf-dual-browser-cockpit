import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { instanceConfig } from '../src/main/instance.mjs';

test('default instances keep the historical shared Chromium sessionData root', () => {
  const base = path.resolve('C:\\AppData\\mcf-dual-browser-cockpit');
  const config = instanceConfig(['--instance=notebook'], base);
  assert.equal(config.id, 'notebook');
  assert.equal(config.userData, path.join(base, 'instances', 'notebook'));
  assert.equal(config.sessionData, base);
  assert.equal(config.isolatedSessionData, false);
});

test('smoke instances can isolate both userData and Chromium sessionData', () => {
  const root = path.resolve('C:\\Temp\\mcf-smoke');
  const config = instanceConfig([
    '--instance=packaged-smoke',
    '--user-data-root=' + root,
    '--isolated-session-data',
  ], 'C:\\AppData\\mcf-dual-browser-cockpit');
  assert.equal(config.userData, path.join(root, 'instances', 'packaged-smoke'));
  assert.equal(config.sessionData, path.join(config.userData, 'session-data'));
  assert.equal(config.isolatedSessionData, true);
});

test('invalid or duplicate user data roots are rejected', () => {
  assert.throws(() => instanceConfig([
    '--instance=smoke', '--user-data-root=relative/path',
  ], 'C:\\AppData\\mcf-dual-browser-cockpit'), /invalid_user_data_root/);
  assert.throws(() => instanceConfig([
    '--instance=smoke',
    '--user-data-root=C:\\Temp\\one',
    '--user-data-root=C:\\Temp\\two',
  ], 'C:\\AppData\\mcf-dual-browser-cockpit'), /invalid_user_data_root/);
});
