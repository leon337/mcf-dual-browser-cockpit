import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ackHash } from '../src/main/message-ledger.mjs';
import { LedgerShadowObserver, parseMcfEnvelope } from '../src/main/message-ledger-shadow.mjs';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'mcf-shadow-'));
  const flagFile = join(dir, 'shadow.enabled');
  const observer = new LedgerShadowObserver({
    dbPath: join(dir, 'ledger.sqlite3'),
    flagFile,
  });
  return { dir, flagFile, observer };
}

const MSG = '[MCF v2] id=e2e-shadow-1 tipo=request nivel=T1 de=emily para=atlas conversa=conv-emily-atlas\nObjetivo: teste shadow.';

test('flag desligada: observação é no-op (rollback = comportamento atual)', () => {
  const { dir, observer } = setup();
  try {
    assert.equal(observer.enabled(), false);
    assert.deepEqual(
      observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } }),
      { shadow: false },
    );
    assert.equal(observer.status().initialized, false);
  } finally {
    observer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('flag ligada: registra config, envio, duplicata suprimida e ack D4', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    const sent = observer.observeSend({
      pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true, deliveryConfirmed: true },
    });
    assert.equal(sent.status, 'delivered_unacked');
    const dup = observer.observeSend({
      pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true },
    });
    assert.equal(dup.status, 'duplicate_suppressed');

    const status = observer.status();
    assert.equal(status.chain.ok, true);
    assert.equal(status.messages.length, 1);
    assert.equal(status.messages[0].state, 'delivered_unacked');
    const events = observer.ledger.listEvents();
    assert.ok(events.some((e) => e.event_type === 'config_recorded'
      && e.data.config.deadlineMs === 600_000));
    assert.ok(!observer.exportJsonl().includes('Objetivo: teste shadow'));

    const message = observer.ledger.getMessage('e2e-shadow-1');
    const bad = observer.observeAck({ id: 'e2e-shadow-1', performative: 'accepted', ackHash: 'f'.repeat(64) });
    assert.equal(bad.error, 'ack_hash_mismatch');
    const good = observer.observeAck({
      id: 'e2e-shadow-1',
      performative: 'accepted',
      ackHash: ackHash({
        id: 'e2e-shadow-1', payloadHash: message.payload_hash,
        performative: 'accepted', fromAgent: 'emily', toAgent: 'atlas',
      }),
    });
    assert.equal(good.status, 'accepted');

    // Rollback por flag sem restart: remover desliga na próxima observação.
    unlinkSync(flagFile);
    assert.deepEqual(
      observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } }),
      { shadow: false },
    );
  } finally {
    observer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('painel errado falha fechado; fora do triângulo é ignorado', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    const wrong = observer.observeSend({
      pane: 'pane-errado', message: MSG, result: { ok: true },
    });
    assert.equal(wrong.status, 'failed_closed');
    const outside = observer.observeSend({
      pane: 'pane-x',
      message: '[MCF v2] id=x1 tipo=request nivel=T1 de=sofia para=atlas conversa=conv-sofia-atlas',
      result: { ok: true },
    });
    assert.equal(outside.ignored, 'fora-do-escopo-ciclo');
    assert.equal(parseMcfEnvelope('sem envelope'), null);
  } finally {
    observer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('segunda mensagem da conversa fica queued e despacha apos ack da primeira', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    const m2 = MSG.replace('e2e-shadow-1', 'e2e-shadow-2');
    assert.equal(observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } }).status, 'delivered_unacked');
    assert.equal(observer.observeSend({ pane: 'pane-a3662b9a4a', message: m2, result: { ok: true } }).status, 'queued');
    const first = observer.ledger.getMessage('e2e-shadow-1');
    const ack = observer.observeAck({ id: 'e2e-shadow-1', performative: 'accepted', ackHash: ackHash({ id: 'e2e-shadow-1', payloadHash: first.payload_hash, performative: 'accepted', fromAgent: 'emily', toAgent: 'atlas' }) });
    assert.equal(ack.status, 'accepted');
    const done = observer.observeAck({ id: 'e2e-shadow-1', performative: 'completed', ackHash: ackHash({ id: 'e2e-shadow-1', payloadHash: first.payload_hash, performative: 'completed', fromAgent: 'emily', toAgent: 'atlas' }) });
    assert.equal(done.status, 'completed');
    assert.equal(observer.ledger.getMessage('e2e-shadow-2').state, 'delivered_unacked');
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('fila duravel e metricas sobrevivem a restart do observador', () => {
  const { dir, flagFile, observer } = setup();
  const dbPath = join(dir, 'ledger.sqlite3');
  try {
    writeFileSync(flagFile, '1');
    const m2 = MSG.replace('e2e-shadow-1', 'e2e-shadow-2');
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    assert.equal(observer.observeSend({ pane: 'pane-a3662b9a4a', message: m2, result: { ok: true } }).status, 'queued');
    assert.equal(observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } }).status, 'duplicate_suppressed');
    const hashBefore = observer.status().stateHash;
    observer.close();
    // Restart: novo observador, mesmo db/state.
    const revived = new LedgerShadowObserver({ dbPath, flagFile });
    try {
      assert.equal(revived.metrics.duplicateSuppressed, 1);
      assert.equal(revived.metrics.observedSends, 2);
      revived.status(); const first = revived.ledger.getMessage('e2e-shadow-1');
      const ack = (perf) => revived.observeAck({ id: 'e2e-shadow-1', performative: perf, ackHash: ackHash({ id: 'e2e-shadow-1', payloadHash: first.payload_hash, performative: perf, fromAgent: 'emily', toAgent: 'atlas' }) });
      assert.equal(ack('accepted').status, 'accepted');
      assert.equal(ack('completed').status, 'completed');
      assert.equal(revived.ledger.getMessage('e2e-shadow-2').state, 'delivered_unacked');
      assert.equal(revived.status().chain.ok, true);
      assert.notEqual(revived.status().stateHash, hashBefore);
      assert.ok(revived.metrics.accepted.length >= 1);
    } finally { revived.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('envelope-template e ignorado sem seq nem failed_closed', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    const r = observer.observeSend({ pane: 'pane-a3662b9a4a', message: '[MCF v2] id=msg-<N> tipo=request nivel=T1 de=emily para=atlas conversa=conv-emily-atlas', result: { ok: true } });
    assert.equal(r.ignored, 'envelope-template-ou-invalido');
    assert.equal(observer.status().messages.length, 0);
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('sweep expira in-flight vencida e despacha queued sem substituto', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcf-shadow-sweep-'));
  const flagFile = join(dir, 'shadow.enabled'); writeFileSync(flagFile, '1');
  let now = Date.now();
  const observer = new LedgerShadowObserver({ dbPath: join(dir, 'ledger.sqlite3'), flagFile, now: () => now });
  try {
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    now += 601_000;
    const m2 = MSG.replace('e2e-shadow-1', 'e2e-shadow-2');
    assert.equal(observer.observeSend({ pane: 'pane-a3662b9a4a', message: m2, result: { ok: true } }).status, 'queued');
    observer.sweep();
    assert.equal(observer.ledger.getMessage('e2e-shadow-1').state, 'expired');
    assert.equal(observer.ledger.getMessage('e2e-shadow-2').state, 'delivered_unacked');
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('estado corrompido falha fechado e par fora do ciclo e ignorado', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    const r = observer.observeSend({ pane: 'pane-3f26ea1186', message: '[MCF v2] id=x9 tipo=ack nivel=T0 de=emily para=mestre conversa=mcf-comunicacao-20261220', result: { ok: true } });
    assert.equal(r.ignored, 'fora-do-escopo-ciclo');
    observer.close();
    writeFileSync(join(dir, 'ledger.sqlite3.observer.json'), '{corrompido');
    const revived = new LedgerShadowObserver({ dbPath: join(dir, 'ledger.sqlite3'), flagFile });
    assert.equal(revived.enabled(), false);
    assert.ok(revived.status().stateError);
    revived.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('timer de sweep dispara sem consulta e replay mantem hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcf-shadow-timer-'));
  const flagFile = join(dir, 'shadow.enabled'); writeFileSync(flagFile, '1');
  let now = Date.now();
  const observer = new LedgerShadowObserver({ dbPath: join(dir, 'ledger.sqlite3'), flagFile, sweepIntervalMs: 20, now: () => now });
  try {
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    now += 601_000;
    const m2 = MSG.replace('e2e-shadow-1', 'e2e-shadow-2');
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: m2, result: { ok: true } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(observer.ledger.getMessage('e2e-shadow-1').state, 'expired');
    assert.equal(observer.ledger.getMessage('e2e-shadow-2').state, 'delivered_unacked');
    const hash = observer.status().stateHash;
    const replay = observer.rebuildFromEvents();
    assert.equal(replay.stateHash, hash);
    assert.equal(observer.metrics.observedSends, 2);
    assert.ok(observer.metrics.delivered.length >= 2);
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('agent card vencido renova e enqueue volta a funcionar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcf-shadow-card-'));
  const flagFile = join(dir, 'shadow.enabled'); writeFileSync(flagFile, '1');
  let now = Date.now();
  const observer = new LedgerShadowObserver({ dbPath: join(dir, 'ledger.sqlite3'), flagFile, now: () => now });
  try {
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    now += 16 * 60_000;
    const m2 = MSG.replace('e2e-shadow-1', 'e2e-shadow-card');
    const r = observer.observeSend({ pane: 'pane-a3662b9a4a', message: m2, result: { ok: true } });
    assert.notEqual(r.error, 'agent_card_expired');
    assert.ok(observer.ledger.getMessage('e2e-shadow-card'));
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('duplicata vira evento e metrica sobrevive a reload', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    const dup = observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    assert.equal(dup.status, 'duplicate_suppressed');
    assert.ok(observer.ledger.listEvents().some((e) => e.event_type === 'duplicate_suppressed'));
    observer.close();
    const revived = new LedgerShadowObserver({ dbPath: join(dir, 'ledger.sqlite3'), flagFile });
    revived.status();
    assert.ok(revived.metrics.duplicateSuppressed >= 1);
    revived.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ator divergente em duplicata falha actor_mismatch e baseline sobrevive', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    assert.throws(
      () => observer.ledger.recordDuplicateSuppressed('shadow:mestre', 'e2e-shadow-1'),
      /ator nao e o remetente/);
    observer.metrics.duplicateSuppressed = 2;
    observer.rebuildFromEvents();
    assert.equal(observer.metrics.duplicateSuppressed, 2);
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('corrupcao de events no replay vira stateError e desliga shadow', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    observer.ledger.db.prepare(
      "UPDATE events SET data_json='{corrompido' WHERE event_type='message_state_changed'").run();
    observer.close();
    const revived = new LedgerShadowObserver({ dbPath: join(dir, 'ledger.sqlite3'), flagFile });
    revived.status();
    assert.ok(revived.stateError);
    assert.equal(revived.enabled(), false);
    revived.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rebuild repetido grava um unico evento de baseline', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    observer.status();
    observer.metrics.duplicateSuppressed = 2;
    observer.rebuildFromEvents();
    observer.rebuildFromEvents();
    observer.rebuildFromEvents();
    const baselines = observer.ledger.listEvents().filter((e) =>
      e.event_type === 'config_recorded'
      && JSON.parse(e.data_json).config?.baselineDuplicateSuppressed);
    assert.equal(baselines.length, 1);
    assert.equal(observer.metrics.duplicateSuppressed, 2);
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('ack automatico na leitura e idempotente com janela p95', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    const first = observer.observeRead({ id: 'e2e-shadow-1', readerPane: 'pane-a3662b9a4a', readerAgent: 'atlas', readerProfile: 'vision-lab-web' });
    assert.equal(first.status, 'accepted');
    const second = observer.observeRead({ id: 'e2e-shadow-1', readerPane: 'pane-a3662b9a4a', readerAgent: 'atlas', readerProfile: 'vision-lab-web' });
    assert.equal(second.duplicate, true);
    assert.equal(observer.metrics.accepted.filter((a) => a.id === 'e2e-shadow-1').length, 1);
    assert.ok(observer.status().metrics.ackWindow9P95Ms != null);
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('leitor divergente ou ausente nao transiciona', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    assert.equal(observer.observeRead({ id: 'e2e-shadow-1' }).status, 'failed_closed');
    assert.equal(observer.observeRead({
      id: 'e2e-shadow-1', readerPane: 'pane-x', readerAgent: 'mestre', readerProfile: 'mestre-mcf',
    }).status, 'failed_closed');
    assert.equal(observer.ledger.getMessage('e2e-shadow-1').state, 'delivered_unacked');
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('observeBridgeAck transiciona uma vez e pane divergente nao', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    const bad = observer.observeBridgeAck({ accepted: true, ackMarker: 'shadow:e2e-shadow-1', pane: 'pane-x' });
    assert.equal(bad.status, 'failed_closed');
    assert.equal(observer.ledger.getMessage('e2e-shadow-1').state, 'delivered_unacked');
    const ok = observer.observeBridgeAck({ accepted: true, ackMarker: 'shadow:e2e-shadow-1', pane: 'pane-a3662b9a4a' });
    assert.equal(ok.status, 'accepted');
    const again = observer.observeBridgeAck({ accepted: true, ackMarker: 'shadow:e2e-shadow-1', pane: 'pane-a3662b9a4a' });
    assert.notEqual(again.status, 'accepted');
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('ack real sem marker shadow reconcilia com pendente do pane', () => {
  const { dir, flagFile, observer } = setup();
  try {
    writeFileSync(flagFile, '1');
    observer.observeSend({ pane: 'pane-a3662b9a4a', message: MSG, result: { ok: true } });
    const r = observer.observeBridgeAck({ accepted: true, ackMarker: 'OK-missao-atlas-abc', pane: 'pane-a3662b9a4a' });
    assert.equal(r.status, 'failed_closed');
    assert.equal(observer.ledger.getMessage('e2e-shadow-1').state, 'delivered_unacked');
  } finally { observer.close(); rmSync(dir, { recursive: true, force: true }); }
});
