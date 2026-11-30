import test from 'node:test';
import assert from 'node:assert/strict';
import { PaneRegistry, MAX_PANES_PER_INSTANCE } from '../src/main/pane-registry.mjs';

function registry() { return new PaneRegistry({ instanceId: 'notebook' }); }
function pane(id, options = {}) {
  const provider = options.provider || (id === 'workspace' ? 'gemini' : 'chatgpt');
  const profileId = options.profileId || id;
  return {
    id, provider, profileId,
    partition: options.partition || 'persist:mcf-profile-' + profileId,
    label: options.label || id,
    initialUrl: options.initialUrl || (provider === 'gemini' ? 'https://gemini.google.com/app' : 'https://chatgpt.com/'),
    view: { webContents: { isDestroyed: () => false } },
  };
}

test('supports four panes, stable IDs and legacy aliases', () => {
  const r = registry();
  for (const id of ['chat', 'workspace', 'pane-3', 'pane-4']) r.register(pane(id));
  assert.equal(r.list().length, MAX_PANES_PER_INSTANCE);
  assert.equal(r.resolveId('Emilly'), 'chat');
  assert.equal(r.resolveId('sofia'), 'workspace');
  assert.equal(r.resolveId('PANE-3'), 'pane-3');
  assert.ok(r.getWebContents('pane-4'));
  assert.throws(() => r.register(pane('pane-5')), /pane_limit_reached/);
});

test('allows the same account profile to back multiple conversations', () => {
  const r = registry();
  r.register(pane('chat', { profileId: 'shared-chat' }));
  r.register(pane('pane-3', { profileId: 'shared-chat' }));
  assert.equal(r.list()[0].profileId, r.list()[1].profileId);
  assert.equal(r.list()[0].available, true);
});

test('rejects profile reuse across providers and invalid identity', () => {
  const r = registry();
  r.register(pane('chat', { profileId: 'shared' }));
  assert.throws(() => r.register(pane('pane-3', {
    provider: 'gemini', profileId: 'shared', partition: 'persist:mcf-profile-shared',
  })), /partition_profile_mismatch/);
  assert.throws(() => r.register(pane('bad/id')), /invalid_pane_id/);
  assert.throws(() => r.register(pane('bad-provider', { provider: 'claude' })), /unsupported_provider/);
  assert.throws(() => r.register(pane('bad-profile', { profileId: '../escape' })), /invalid_profile_id/);
});

test('snapshot excludes browser objects, content, cookies and credentials', () => {
  const r = registry();
  const d = r.register(pane('chat'));
  assert.deepEqual(Object.keys(d), ['instanceId', 'id', 'provider', 'profileId', 'label', 'initialUrl', 'available']);
  assert.equal(JSON.stringify(r.list()).includes('webContents'), false);
});

test('unregistered or destroyed panes cannot be controlled', () => {
  const r = registry();
  r.register({ ...pane('chat'), view: { webContents: { isDestroyed: () => true } } });
  assert.equal(r.getWebContents('chat'), null);
  assert.equal(r.resolveId('unknown'), null);
  assert.equal(r.unregister('chat'), true);
  assert.equal(r.resolveId('chat'), null);
});
