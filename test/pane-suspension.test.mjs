import test from 'node:test';
import assert from 'node:assert/strict';
import { suspensionBlockReason, planBootPanes, stageCapacity } from '../src/main/pane-suspension.mjs';
import { PaneRegistry } from '../src/main/pane-registry.mjs';

test('suspension guards refuse core, aux, reconciliation, delivery, generation', () => {
  assert.equal(suspensionBlockReason({ paneId: 'chat' }), 'core_pane_cannot_be_suspended');
  assert.equal(suspensionBlockReason({ paneId: 'workspace' }), 'core_pane_cannot_be_suspended');
  assert.equal(suspensionBlockReason({ paneId: 'pane-a', suspended: true }), 'pane_already_suspended');
  assert.equal(suspensionBlockReason({ paneId: 'pane-a', auxWindowOpen: true }), 'pane_aux_window_open');
  assert.equal(suspensionBlockReason({ paneId: 'pane-a', reconciliationRequired: true }), 'pane_reconciliation_required');
  assert.equal(suspensionBlockReason({ paneId: 'pane-a', bridgeBusy: true }), 'pane_delivery_in_progress');
  assert.equal(suspensionBlockReason({ paneId: 'pane-a', queueDepth: 2 }), 'pane_delivery_in_progress');
  assert.equal(suspensionBlockReason({ paneId: 'pane-a', generationActive: true }), 'pane_generation_active');
  assert.equal(suspensionBlockReason({ paneId: 'pane-a', generationActive: null }), 'pane_generation_unknown');
  assert.equal(suspensionBlockReason({ paneId: 'pane-a', loading: true }), 'pane_loading');
  assert.equal(suspensionBlockReason({ paneId: 'pane-a' }), null);
});

const saved = [
  { id: 'chat' }, { id: 'workspace' }, { id: 'pane-a' },
  { id: 'pane-b' }, { id: 'pane-c', suspended: true }, { id: 'pane-d' },
];

test('boot leve: core + pinned + visible live, rest suspended', () => {
  const plan = planBootPanes({
    savedPanes: saved, pinnedPaneId: 'pane-a',
    stagePaneOrder: ['pane-b', 'pane-c', 'pane-d', 'chat', 'workspace'],
    stageMode: '1x', lazyRestore: true,
  });
  assert.equal(plan.get('chat'), 'live');
  assert.equal(plan.get('workspace'), 'live');
  assert.equal(plan.get('pane-a'), 'live');
  assert.equal(plan.get('pane-b'), 'live');
  assert.equal(plan.get('pane-c'), 'suspended');
  assert.equal(plan.get('pane-d'), 'suspended');
});

test('boot leve 2x2 keeps four stage panes live', () => {
  assert.equal(stageCapacity('2x2'), 4);
  const plan = planBootPanes({
    savedPanes: saved, pinnedPaneId: 'chat',
    stagePaneOrder: ['pane-a', 'pane-b', 'pane-c', 'pane-d'],
    stageMode: '2x2', lazyRestore: true,
  });
  assert.equal(plan.get('pane-d'), 'live');
});

test('saved suspended on screen resumes live; lazy off restores all but suspended', () => {
  const onScreen = planBootPanes({
    savedPanes: saved, pinnedPaneId: 'pane-c',
    stagePaneOrder: ['pane-a'], stageMode: '1x', lazyRestore: true,
  });
  assert.equal(onScreen.get('pane-c'), 'live');
  const eager = planBootPanes({ savedPanes: saved, lazyRestore: false });
  assert.equal(eager.get('pane-d'), 'live');
  assert.equal(eager.get('pane-c'), 'suspended');
});

test('registry suspend keeps metadata and resume reattaches view', () => {
  const registry = new PaneRegistry({ instanceId: 'test' });
  const view = { webContents: { isDestroyed: () => false } };
  registry.register({
    id: 'pane-a', provider: 'web', profileId: 'prof-a',
    partition: 'persist:mcf-profile-prof-a', label: 'A',
    initialUrl: 'https://example.com/', view,
  });
  assert.equal(registry.describe('pane-a').available, true);
  assert.equal(registry.suspend('pane-a', 'https://example.com/ultima'), true);
  const suspended = registry.describe('pane-a');
  assert.equal(suspended.suspended, true);
  assert.equal(suspended.available, false);
  assert.equal(suspended.label, 'A');
  assert.equal(suspended.initialUrl, 'https://example.com/ultima');
  assert.equal(registry.getWebContents('pane-a'), null);
  assert.equal(registry.attachView('pane-a', view), true);
  assert.equal(registry.describe('pane-a').suspended, false);
  assert.equal(registry.describe('pane-a').available, true);
});

test('registry can register born-suspended without a view', () => {
  const registry = new PaneRegistry({ instanceId: 'test' });
  registry.register({
    id: 'pane-b', provider: 'web', profileId: 'prof-b',
    partition: 'persist:mcf-profile-prof-b', label: 'B',
    initialUrl: 'https://example.org/', view: null, suspended: true,
  });
  assert.equal(registry.describe('pane-b').suspended, true);
  assert.equal(registry.isSuspended('pane-b'), true);
});