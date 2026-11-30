import test from 'node:test';
import assert from 'node:assert/strict';
import { PaneRegistry } from '../src/main/pane-registry.mjs';
import {
  releaseClosedWindowPaneResources,
  reopenAfterWindowTeardown,
} from '../src/main/window-lifecycle.mjs';

function makePane(id, provider = 'chatgpt', profileId = id) {
  return {
    id,
    provider,
    profileId,
    partition: 'persist:mcf-profile-' + profileId,
    label: id,
    initialUrl: provider === 'gemini'
      ? 'https://gemini.google.com/app'
      : 'https://chatgpt.com/',
    view: { webContents: { isDestroyed: () => false } },
  };
}

test('closing a window clears pane views and registrations so canonical IDs can be reused', () => {
  const paneRegistry = new PaneRegistry({ instanceId: 'window-reopen' });
  const paneViews = new Map();
  for (const [id, provider, profile] of [
    ['chat', 'chatgpt', 'chat-main'],
    ['workspace', 'gemini', 'gemini-main'],
    ['pane-3', 'chatgpt', 'profile-chat-3'],
  ]) {
    const view = { webContents: { isDestroyed: () => false } };
    paneRegistry.register({ ...makePane(id, provider, profile), view });
    paneViews.set(id, view);
  }

  const released = releaseClosedWindowPaneResources({ paneRegistry, paneViews });
  assert.equal(released, 3);
  assert.equal(paneRegistry.list().length, 0);
  assert.equal(paneViews.size, 0);

  paneRegistry.register(makePane('chat', 'chatgpt', 'chat-main'));
  paneRegistry.register(makePane('workspace', 'gemini', 'gemini-main'));
  assert.deepEqual(paneRegistry.list().map((pane) => pane.id), ['chat', 'workspace']);
});

test('Dock reactivation waits for the previous bridge teardown', async () => {
  let finishTeardown;
  const teardown = new Promise((resolve) => { finishTeardown = resolve; });
  const events = [];
  let hasMainWindow = false;

  const reopening = reopenAfterWindowTeardown({
    teardown,
    hasOpenWindows: () => false,
    hasMainWindow: () => hasMainWindow,
    createWindow: () => {
      events.push('create');
      hasMainWindow = true;
    },
  });

  await Promise.resolve();
  assert.deepEqual(events, []);
  finishTeardown();
  assert.equal(await reopening, true);
  assert.deepEqual(events, ['create']);
});

test('concurrent activation does not create a second window', async () => {
  let finishTeardown;
  const teardown = new Promise((resolve) => { finishTeardown = resolve; });
  let hasMainWindow = false;
  let createCount = 0;
  const options = {
    teardown,
    hasOpenWindows: () => false,
    hasMainWindow: () => hasMainWindow,
    createWindow: () => { createCount += 1; hasMainWindow = true; },
  };

  const first = reopenAfterWindowTeardown(options);
  const second = reopenAfterWindowTeardown(options);
  finishTeardown();
  const results = await Promise.all([first, second]);

  assert.equal(createCount, 1);
  assert.equal(results.filter(Boolean).length, 1);
});

test('activation is skipped when another BrowserWindow is already open', async () => {
  let createCount = 0;
  const reopened = await reopenAfterWindowTeardown({
    teardown: Promise.resolve(),
    hasOpenWindows: () => true,
    hasMainWindow: () => false,
    createWindow: () => { createCount += 1; },
  });
  assert.equal(reopened, false);
  assert.equal(createCount, 0);
});

test('activation is skipped when the main window already exists', async () => {
  let createCount = 0;
  const reopened = await reopenAfterWindowTeardown({
    teardown: Promise.resolve(),
    hasOpenWindows: () => false,
    hasMainWindow: () => true,
    createWindow: () => { createCount += 1; },
  });
  assert.equal(reopened, false);
  assert.equal(createCount, 0);
});

test('failed teardown is reported and prevents a duplicate runtime', async () => {
  const failure = new Error('bridge_stop_failed');
  const errors = [];
  let createCount = 0;
  const reopened = await reopenAfterWindowTeardown({
    teardown: Promise.reject(failure),
    hasOpenWindows: () => false,
    hasMainWindow: () => false,
    createWindow: () => { createCount += 1; },
    onTeardownError: (error) => errors.push(error),
  });

  assert.equal(reopened, false);
  assert.deepEqual(errors, [failure]);
  assert.equal(createCount, 0);
});

test('resolved teardown failure is reported and prevents Dock reactivation', async () => {
  const failure = new Error('bridge_stop_failed');
  const errors = [];
  let createCount = 0;
  const reopened = await reopenAfterWindowTeardown({
    teardown: Promise.resolve({ ok: false, error: failure }),
    hasOpenWindows: () => false,
    hasMainWindow: () => false,
    createWindow: () => { createCount += 1; },
    onTeardownError: (error) => errors.push(error),
  });

  assert.equal(reopened, false);
  assert.deepEqual(errors, [failure]);
  assert.equal(createCount, 0);
});
test('invalid reopen dependencies are rejected', async () => {
  await assert.rejects(
    reopenAfterWindowTeardown({}),
    /invalid_window_reopen_dependencies/,
  );
});
