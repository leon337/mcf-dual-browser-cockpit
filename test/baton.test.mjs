import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BATON_SCHEMA, createBatonStore, normalizeBatonTransfer, batonMatchesPane,
} from '../src/main/baton.mjs';
import {
  DEFAULT_CONTROL_SETTINGS, normalizeControlSettings, validateControlSettings,
} from '../src/main/control-settings.mjs';
import { LocalAgentBridge } from '../src/main/bridge.mjs';

const complete = {
  missionId: '614', holder: 'Atlas', reviewer: 'Sofia', approver: 'Leandro',
  objective: 'Bastao visivel no cockpit', state: 'em revisao',
  artifact: 'PR do cockpit', evidence: 'testes verdes', receiver: 'Carlos',
};

test('complete transfer is accepted and receiver becomes holder', () => {
  const store = createBatonStore();
  const result = store.transfer(complete, '2026-12-17T16:00:00.000Z');
  assert.equal(result.ok, true);
  assert.equal(result.baton.holder, 'Carlos');
  assert.equal(result.baton.previousHolder, 'Atlas');
  assert.equal(result.baton.reviewer, 'Sofia');
  assert.equal(result.baton.approver, 'Leandro');
  assert.equal(result.baton.transfers, 1);
  assert.equal(result.baton.updatedAt, '2026-12-17T16:00:00.000Z');
});

test('incomplete transfer is refused with missing fields and state untouched', () => {
  const store = createBatonStore();
  store.transfer(complete);
  for (const field of ['objective', 'state', 'artifact', 'evidence', 'receiver']) {
    const input = { ...complete, receiver: 'Leo' };
    delete input[field];
    const result = store.transfer(input);
    assert.equal(result.ok, false, field);
    assert.equal(result.error, 'baton_transfer_incomplete');
    assert.deepEqual(result.missing, [field]);
  }
  assert.equal(store.get('614').holder, 'Carlos');
  assert.equal(store.get('614').transfers, 1);
  assert.equal(normalizeBatonTransfer(null).ok, false);
  assert.equal(normalizeBatonTransfer({ ...complete, evidence: '  ' }).error,
    'baton_transfer_incomplete');
});

test('portuguese aliases are accepted; reviewer/approver are preserved', () => {
  const store = createBatonStore();
  store.transfer(complete);
  const result = store.transfer({
    missao: '614', objetivo: 'Revisar', estado: 'revisando',
    artefato: 'diff', evidencia: 'leitura', receptor: 'Sofia',
  });
  assert.equal(result.ok, true);
  assert.equal(result.baton.holder, 'Sofia');
  assert.equal(result.baton.previousHolder, 'Carlos');
  assert.equal(result.baton.reviewer, 'Sofia');
  assert.equal(result.baton.approver, 'Leandro');
  assert.equal(result.baton.transfers, 2);
});

test('query returns holder/reviewer/approver; unknown mission is null', () => {
  const store = createBatonStore();
  assert.equal(store.get('614'), null);
  store.transfer(complete);
  const baton = store.get('614');
  assert.deepEqual(
    { holder: baton.holder, reviewer: baton.reviewer, approver: baton.approver },
    { holder: 'Carlos', reviewer: 'Sofia', approver: 'Leandro' },
  );
  assert.equal(store.list().length, 1);
});

test('snapshot/restore round-trips (persistence across restart)', () => {
  const store = createBatonStore();
  store.transfer(complete);
  const snapshot = store.snapshot('2026-12-17T16:05:00.000Z');
  assert.equal(snapshot.schema, BATON_SCHEMA);
  const restored = createBatonStore(JSON.parse(JSON.stringify(snapshot)));
  assert.deepEqual(restored.get('614'), store.get('614'));
  // Corrupt/incomplete persisted records are dropped, never crash boot.
  const dirty = createBatonStore({ schema: BATON_SCHEMA, batons: [
    { missionId: 'x' }, null, 'lixo', snapshot.batons[0],
  ] });
  assert.deepEqual(dirty.list().map(b => b.missionId), ['614']);
});

test('holder matches pane by id, profile or label (accents ignored)', () => {
  const baton = { holder: 'Léo' };
  assert.equal(batonMatchesPane(baton, { id: 'pane-1', profileId: 'muse-leo', label: 'Muse · Leo' }), true);
  assert.equal(batonMatchesPane({ holder: 'Carlos' },
    { id: 'carlos', profileId: 'muse-carlos', label: 'Muse · Carlos' }), true);
  assert.equal(batonMatchesPane({ holder: 'Carlos' },
    { id: 'sofia', profileId: 'muse-sofia', label: 'Muse · Sofia' }), false);
  assert.equal(batonMatchesPane({ holder: '' }, { id: 'carlos' }), false);
});

test('visibleBaton flag defaults on, is reversible and validated', () => {
  assert.equal(DEFAULT_CONTROL_SETTINGS.visibleBaton, true);
  assert.equal(normalizeControlSettings({ visibleBaton: false }).visibleBaton, false);
  assert.equal(normalizeControlSettings({ visibleBaton: 'yes' }).visibleBaton, true);
  assert.equal(validateControlSettings(
    { ...DEFAULT_CONTROL_SETTINGS, visibleBaton: false }).ok, true);
  assert.equal(validateControlSettings(
    { ...DEFAULT_CONTROL_SETTINGS, visibleBaton: 'no' }).error,
    'visibleBaton_must_be_boolean');
});

test('bridge routes: GET /v1/baton and POST /v1/baton/transfer', async () => {
  const store = createBatonStore();
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => null,
    captureDir: '/tmp',
    getBaton: (mission) => mission ? { baton: store.get(mission) } : { batons: store.list() },
    transferBaton: (input) => store.transfer(input),
  });
  const state = await bridge.start(0);
  const base = `http://127.0.0.1:${state.port}`;
  const headers = { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' };
  try {
    let res = await fetch(`${base}/v1/baton`, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).batons, []);

    res = await fetch(`${base}/v1/baton/transfer`, {
      method: 'POST', headers, body: JSON.stringify({ missionId: '614', receiver: 'Carlos' }),
    });
    assert.equal(res.status, 422);
    const refused = await res.json();
    assert.equal(refused.error, 'baton_transfer_incomplete');
    assert.ok(refused.missing.includes('evidence'));

    res = await fetch(`${base}/v1/baton/transfer`, {
      method: 'POST', headers, body: JSON.stringify(complete),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).baton.holder, 'Carlos');

    res = await fetch(`${base}/v1/baton?mission=614`, { headers });
    const body = await res.json();
    assert.equal(body.baton.holder, 'Carlos');
    assert.equal(body.baton.reviewer, 'Sofia');
    assert.equal(body.baton.approver, 'Leandro');

    // Auth is still required.
    res = await fetch(`${base}/v1/baton`);
    assert.equal(res.status, 401);
  } finally {
    await bridge.stop?.();
  }
});

test('renderer shows baton badge in chip without growing chrome', () => {
  const renderer = readFileSync(new URL('../src/renderer/renderer.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../src/main/main.mjs', import.meta.url), 'utf8');
  assert.match(renderer, /agent-chip-baton/);
  assert.match(renderer, /baton-holder/);
  assert.match(renderer, /revisor/);
  assert.match(styles, /\.agent-chip\.baton-holder/);
  assert.match(html, /id="settingsVisibleBaton"/);
  assert.match(main, /baton-state\.json/);
  assert.match(main, /holdsBaton/);
});
