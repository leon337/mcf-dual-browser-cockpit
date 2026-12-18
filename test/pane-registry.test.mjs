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

test('supports up to 16 panes, stable IDs and no legacy sofia/emily aliases (P0 #629)', () => {
  const r = registry();
  const ids = ['chat', 'workspace', ...Array.from({ length: MAX_PANES_PER_INSTANCE - 2 }, (_, i) => `pane-${i + 3}`)];
  for (const id of ids) r.register(pane(id, { provider: id.startsWith('pane-') ? 'web' : undefined }));
  assert.equal(r.list().length, MAX_PANES_PER_INSTANCE);
  assert.equal(MAX_PANES_PER_INSTANCE, 16);
  assert.equal(r.resolveId('Emilly'), null);
  assert.equal(r.resolveId('emily'), null);
  assert.equal(r.resolveId('sofia'), null);
  assert.equal(r.resolveId('sophia'), null);
  assert.equal(r.resolveId('PANE-3'), 'pane-3');
  assert.ok(r.getWebContents('pane-16'));
  assert.throws(() => r.register(pane('pane-17', { provider: 'web' })), /pane_limit_reached/);
});

test('allows web and gemini panes to share persist:mcf-workspace for persistent logins', () => {
  const r = registry();
  r.register(pane('workspace', {
    provider: 'gemini',
    profileId: 'workspace-shared',
    partition: 'persist:mcf-workspace',
  }));
  r.register(pane('web-1', {
    provider: 'web',
    profileId: 'workspace-shared',
    partition: 'persist:mcf-workspace',
    initialUrl: 'https://github.com/',
  }));
  assert.equal(r.list().length, 2);
  assert.equal(r.list()[1].provider, 'web');
  assert.equal(r.list()[1].profileId, 'workspace-shared');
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
  assert.deepEqual(Object.keys(d), ['instanceId', 'id', 'provider', 'profileId', 'label', 'initialUrl', 'suspended', 'missionId', 'agent', 'agentId', 'available']);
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
