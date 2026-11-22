import test from 'node:test';
import assert from 'node:assert/strict';
import { PaneRegistry, MAX_PANES_PER_INSTANCE } from '../src/main/pane-registry.mjs';

function registry() { return new PaneRegistry({ instanceId: 'notebook' }); }
function pane(id) {
  return { id, provider: id === 'workspace' ? 'gemini' : 'chatgpt', partition: 'persist:mcf-' + id,
    view: { webContents: { isDestroyed: () => false } } };
}

test('maximum four independent panes, stable IDs and legacy aliases', () => {
  const r = registry();
  for (const id of ['chat', 'workspace', 'pane-3', 'pane-4']) r.register(pane(id));
  assert.equal(r.list().length, MAX_PANES_PER_INSTANCE);
  assert.equal(r.resolveId('Emilly'), 'chat');
  assert.equal(r.resolveId('sofia'), 'workspace');
  assert.equal(r.resolveId('PANE-3'), 'pane-3');
  assert.ok(r.getWebContents('pane-4'));
  assert.throws(() => r.register(pane('pane-5')), /pane_limit_reached/);
});

test('rejects duplicate panes, shared partitions and invalid IDs', () => {
  const r = registry();
  r.register(pane('chat'));
  assert.throws(() => r.register(pane('chat')), /already_registered/);
  assert.throws(() => r.register({ ...pane('new'), partition: 'persist:mcf-chat' }), /partition_already_registered/);
  assert.throws(() => r.register(pane('bad/id')), /invalid_pane_id/);
});

test('snapshot excludes browser objects, content, cookies and credentials', () => {
  const r = registry();
  const d = r.register(pane('chat'));
  assert.deepEqual(Object.keys(d), ['instanceId', 'id', 'provider', 'partition', 'available']);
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
