import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalAgentBridge } from '../src/main/bridge.mjs';

function makeBridge() {
  const panes = [
    { id: 'chat', provider: 'chatgpt', profileId: 'chat', label: 'ChatGPT · principal', url: 'https://chatgpt.com/', available: true },
    { id: 'workspace', provider: 'gemini', profileId: 'workspace-shared', label: 'Gemini · workspace', url: 'https://gemini.google.com/app', available: true },
  ];
  let stageMode = '1x';
  let pinnedPaneId = 'chat';
  const activity = [];
  let seq = 1;

  const bridge = new LocalAgentBridge({ wakeBeforeSend: false,
    port: 0,
    instanceId: 'test-stage',
    getWebContents: () => null,
    getTargetInfo: (pane) => panes.find(p => p.id === pane) || panes[1],
    listPanes: () => panes.map(p => ({ ...p, pane: p.id })),
    getPaneStates: () => panes.map(p => ({ ...p, pane: p.id })),
    getStageState: () => ({
      stageMode,
      pinnedPaneId,
      stagePaneOrder: panes.filter(p => p.id !== pinnedPaneId).map(p => p.id),
      agentActivePaneId: activity.at(-1) || null,
      maxPanes: 16,
    }),
    openPane: async (opts = {}) => {
      const id = `web-${seq++}`;
      const next = {
        id,
        provider: opts.provider || 'web',
        profileId: opts.isolated ? `isolated-${id}` : 'workspace-shared',
        label: opts.label || id,
        url: opts.url || 'https://www.google.com/',
        available: true,
      };
      panes.push(next);
      return { ok: true, pane: next };
    },
    focusPane: async ({ pane, pin, stageMode: nextMode } = {}) => {
      if (nextMode) stageMode = nextMode;
      if (pin && pane) pinnedPaneId = pane;
      return { ok: true, pane: pane || null, pinnedPaneId, stageMode };
    },
    closePane: async (paneId) => {
      const idx = panes.findIndex(p => p.id === paneId);
      if (idx === -1 || paneId === 'chat' || paneId === 'workspace') {
        return { ok: false, error: 'cannot_close_pane' };
      }
      panes.splice(idx, 1);
      return { ok: true, pane: paneId };
    },
    onAgentPaneActivity: (paneId) => activity.push(paneId),
  });

  return { bridge, panes, activity };
}

test('dynamic stage bridge opens, lists, focuses, closes panes and enforces pause gate', async (t) => {
  const { bridge, activity } = makeBridge();
  const started = await bridge.start();
  t.after(() => bridge.stop());

  const headers = {
    Authorization: `Bearer ${started.token}`,
    'X-MCF-Instance': 'test-stage',
    'Content-Type': 'application/json',
  };
  const base = `http://127.0.0.1:${started.port}`;

  const list1 = await fetch(`${base}/v1/panes`, { headers }).then(r => r.json());
  assert.equal(list1.ok, true);
  assert.equal(list1.panes.length, 2);
  assert.equal(list1.maxPanes, 16);

  const opened = await fetch(`${base}/v1/panes/open`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: 'https://github.com/leon337/mcf-dual-browser-cockpit', label: 'GitHub Repo' }),
  }).then(r => r.json());
  assert.equal(opened.ok, true);
  assert.equal(opened.pane.id, 'web-1');
  assert.equal(opened.pane.profileId, 'workspace-shared');
  assert.ok(activity.includes('web-1'));

  const focused = await fetch(`${base}/v1/panes/focus`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ pane: 'web-1', stageMode: '2x' }),
  }).then(r => r.json());
  assert.equal(focused.ok, true);
  assert.equal(focused.stageMode, '2x');

  bridge.setPaused(true);
  const pausedRes = await fetch(`${base}/v1/panes/open`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: 'https://example.com/' }),
  });
  assert.equal(pausedRes.status, 423);

  bridge.setPaused(false);
  const closed = await fetch(`${base}/v1/panes/close`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ pane: 'web-1' }),
  }).then(r => r.json());
  assert.equal(closed.ok, true);
  assert.equal(closed.pane, 'web-1');
});
