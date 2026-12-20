import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  MessageLedger,
  ackHash,
  canonicalJson,
  payloadHash,
} from '../src/main/message-ledger.mjs';

const T0 = Date.parse('2026-12-20T16:00:00.000Z');

function setup({ dbPath = ':memory:' } = {}) {
  let now = T0;
  const ledger = new MessageLedger({ dbPath, now: () => now });
  ledger.registerAgent({ agentId: 'emily', profileId: 'profile-emily' });
  ledger.registerAgent({ agentId: 'atlas', profileId: 'vision-lab-web' });
  ledger.registerAgent({ agentId: 'mestre', profileId: 'mestre-mcf' });
  ledger.openConversation({
    id: 'conv-emily-atlas',
    participants: ['emily', 'atlas'],
    missionId: 'arquitetura-20261220',
  });
  ledger.openConversation({
    id: 'conv-atlas-mestre',
    participants: ['atlas', 'mestre'],
    missionId: 'arquitetura-20261220',
  });
  return {
    ledger,
    setNow(ms) { now = ms; },
    enqueue(id, overrides = {}) {
      return ledger.enqueue({
        id,
        conversationId: 'conv-emily-atlas',
        fromAgent: 'emily',
        fromProfileId: 'profile-emily',
        toAgent: 'atlas',
        toProfileId: 'vision-lab-web',
        payload: { objetivo: 'rodada', id },
        deadline: new Date(T0 + 60_000).toISOString(),
        ...overrides,
      });
    },
  };
}

function deliver(ledger, id) {
  ledger.dispatch(id, { observedProfileId: 'vision-lab-web' });
  ledger.markDeliveredUnacked(id);
}

test('hash canonizado ignora ordem de chaves e campos voláteis', () => {
  const a = payloadHash({ b: 2, a: { d: 4, c: 3 }, ts: 'x', paneId: 'p1' });
  const b = payloadHash({ a: { c: 3, d: 4 }, b: 2, received_at: 'y' });
  assert.equal(a, b);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.notEqual(
    ackHash({ id: 'm1', payloadHash: a, performative: 'accepted' }),
    ackHash({ id: 'm1', payloadHash: a, performative: 'completed' }),
  );
});

test('idempotência: mesmo id+hash suprime, id+hash diferente quarentena', () => {
  const { ledger, enqueue } = setup();
  assert.equal(enqueue('m1').status, 'queued');
  assert.equal(enqueue('m1').status, 'duplicate_suppressed');
  const conflict = enqueue('m1', { payload: { objetivo: 'outro' } });
  assert.equal(conflict.status, 'quarantined');
  // Original intacto, um único registro, eventos de auditoria presentes.
  assert.equal(ledger.getMessage('m1').state, 'queued');
  const types = ledger.listEvents().map((e) => e.event_type);
  assert.ok(types.includes('duplicate_suppressed'));
  assert.ok(types.includes('message_quarantined'));
});

test('seq contíguo por conversa e conversas em paralelo', () => {
  const { ledger, enqueue } = setup();
  const a1 = enqueue('a1');
  const a2 = enqueue('a2');
  const b1 = ledger.enqueue({
    id: 'b1',
    conversationId: 'conv-atlas-mestre',
    fromAgent: 'atlas',
    fromProfileId: 'vision-lab-web',
    toAgent: 'mestre',
    toProfileId: 'mestre-mcf',
    payload: { objetivo: 'paralela' },
  });
  assert.equal(a1.message.seq, 1);
  assert.equal(a2.message.seq, 2);
  assert.equal(b1.message.seq, 1);
  // Uma em voo por conversa: a2 não despacha enquanto a1 ocupa o slot,
  // mas a conversa paralela despacha normalmente.
  deliver(ledger, 'a1');
  assert.throws(() => ledger.dispatch('a2'), /in-flight/);
  assert.equal(ledger.dispatch('b1', { observedProfileId: 'mestre-mcf' }).status, 'dispatching');
});

test('transições inválidas são recusadas', () => {
  const { ledger, enqueue } = setup();
  enqueue('m1');
  assert.throws(
    () => ledger.ack('m1', 'accepted', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' }),
    /not a legal transition/,
  );
  deliver(ledger, 'm1');
  ledger.ack('m1', 'accepted', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  ledger.ack('m1', 'completed', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  assert.throws(() => ledger.transition('m1', 'working', { actorAgent: 'atlas' }), /not a legal/);
});

test('ack semântico: perfil divergente e hash errado rejeitados sem matar a mensagem', () => {
  const { ledger, enqueue } = setup();
  enqueue('m1');
  deliver(ledger, 'm1');
  assert.throws(
    () => ledger.ack('m1', 'accepted', { actorAgent: 'atlas', actorProfileId: 'perfil-errado' }),
    /bound to profile/,
  );
  assert.throws(
    () => ledger.transition('m1', 'accepted', {
      actorAgent: 'atlas',
      actorProfileId: 'vision-lab-web',
      ackHash: 'f'.repeat(64),
    }),
    /ack hash/,
  );
  assert.throws(
    () => ledger.ack('m1', 'accepted', { actorAgent: 'mestre', actorProfileId: 'mestre-mcf' }),
    /ack from mestre/,
  );
  assert.equal(ledger.getMessage('m1').state, 'delivered_unacked');
  assert.equal(
    ledger.listEvents().filter((e) => e.event_type === 'ack_rejected').length,
    3,
  );
  // Ack legítimo depois das tentativas forjadas continua funcionando.
  ledger.ack('m1', 'accepted', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  assert.equal(ledger.getMessage('m1').state, 'accepted');
  // Bastão com o destinatário e lease visível.
  const conv = ledger.getConversation('conv-emily-atlas');
  assert.equal(conv.turn_holder, 'atlas');
  assert.equal(conv.lease_expires_at, new Date(T0 + 60_000).toISOString());
});

test('endereçamento: perfil observado divergente no dispatch falha fechado', () => {
  const { ledger, enqueue } = setup();
  enqueue('m1');
  const result = ledger.dispatch('m1', { observedProfileId: 'perfil-de-outro' });
  assert.equal(result.status, 'failed_closed');
  assert.equal(ledger.getMessage('m1').state, 'failed_closed');
  // Enqueue com binding errado nem entra.
  assert.throws(() => enqueue('m2', { fromProfileId: 'x' }), /bound to profile/);
  assert.equal(ledger.getMessage('m2'), null);
});

test('expiração pré-ack expira; lease pós-ack vira uncertain sem transferir turno', () => {
  const { ledger, enqueue, setNow } = setup();
  enqueue('pre');
  enqueue('post');
  deliver(ledger, 'post');
  // 'pre' continua queued atrás do slot; expira pelo deadline.
  ledger.ack('post', 'accepted', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  setNow(T0 + 61_000);
  const swept = ledger.sweepDeadlines();
  assert.deepEqual(
    swept.sort((x, y) => x.id.localeCompare(y.id)),
    [
      { id: 'post', toState: 'uncertain' },
      { id: 'pre', toState: 'expired' },
    ],
  );
  assert.equal(ledger.getConversation('conv-emily-atlas').turn_holder, 'atlas');
  assert.ok(ledger.listEvents().some((e) => e.event_type === 'lease_expired_alert'));
});

test('cancelamento pré-ack pelo remetente; pós-ack só o destinatário', () => {
  const { ledger, enqueue } = setup();
  enqueue('pre');
  assert.throws(
    () => ledger.transition('pre', 'cancelled', { actorAgent: 'atlas' }),
    /pre-ack cancellation/,
  );
  ledger.transition('pre', 'cancelled', { actorAgent: 'emily' });
  assert.equal(ledger.getMessage('pre').state, 'cancelled');

  enqueue('post');
  deliver(ledger, 'post');
  ledger.ack('post', 'accepted', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  assert.throws(
    () => ledger.transition('post', 'cancelled', { actorAgent: 'emily' }),
    /post-ack cancellation/,
  );
  ledger.transition('post', 'cancelled', { actorAgent: 'atlas' });
  assert.equal(ledger.getMessage('post').state, 'cancelled');
  assert.equal(ledger.getConversation('conv-emily-atlas').turn_holder, null);
});

test('restart simulado: reabrir o SQLite preserva estado e reconcilia', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcf-ledger-'));
  const dbPath = join(dir, 'ledger.sqlite3');
  try {
    const first = setup({ dbPath });
    first.enqueue('m1');
    first.ledger.dispatch('m1', { observedProfileId: 'vision-lab-web' });
    first.ledger.close();

    // "Restart do dispatcher": nova instância sobre o mesmo arquivo.
    const ledger = new MessageLedger({ dbPath, now: () => T0 + 5_000 });
    assert.equal(ledger.getMessage('m1').state, 'dispatching');
    // Inspeção do painel achou a bolha: volta a delivered_unacked, sem duplicar.
    assert.equal(ledger.reconcile('m1', 'found_in_pane').status, 'delivered_unacked');
    ledger.ack('m1', 'accepted', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
    assert.equal(ledger.getMessage('m1').state, 'accepted');
    ledger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reconciliação not_found reenfileira mesmo id contando tentativa; ambiguous fica uncertain', () => {
  const { ledger, enqueue } = setup();
  enqueue('m1');
  ledger.dispatch('m1', { observedProfileId: 'vision-lab-web' });
  assert.equal(ledger.reconcile('m1', 'ambiguous').status, 'uncertain');
  const requeued = ledger.reconcile('m1', 'not_found');
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.message.attempts, 1);
  assert.equal(requeued.message.seq, 1);
});

test('reconstrução só pelos events reproduz as projeções', () => {
  const { ledger, enqueue } = setup();
  enqueue('m1');
  enqueue('m2');
  enqueue('m1'); // duplicate_suppressed (auditoria)
  deliver(ledger, 'm1');
  ledger.ack('m1', 'accepted', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  ledger.ack('m1', 'working', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  const before = ledger.snapshotProjections();
  const { eventsReplayed } = ledger.rebuildProjections();
  assert.ok(eventsReplayed > 0);
  assert.deepEqual(ledger.snapshotProjections(), before);
  // Export JSONL de auditoria: uma linha por evento, seq monotônico.
  const lines = ledger.exportJsonl().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, eventsReplayed);
  assert.deepEqual(
    lines.map((l) => l.ledger_seq),
    lines.map((_, i) => i + 1),
  );
});

test('T2 exige Leandro direto; superseded pré-ack; input_required não-terminal', () => {
  const { ledger, enqueue } = setup();
  assert.throws(() => enqueue('t2', { risk: 'T2' }), /T2 requires/);
  assert.equal(enqueue('t2', { risk: 'T2', authorizedBy: 'leandro_direct' }).status, 'queued');
  ledger.transition('t2', 'cancelled', { actorAgent: 'emily' });

  enqueue('old');
  enqueue('new', { supersedes: 'old' });
  assert.equal(ledger.getMessage('old').state, 'superseded');

  deliver(ledger, 'new');
  ledger.ack('new', 'accepted', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  ledger.ack('new', 'input_required', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  assert.throws(() => ledger.closeConversation('conv-emily-atlas'), /non-terminal/);
  ledger.ack('new', 'working', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  ledger.ack('new', 'completed', { actorAgent: 'atlas', actorProfileId: 'vision-lab-web' });
  ledger.closeConversation('conv-emily-atlas', { actorAgent: 'emily' });
  assert.equal(ledger.getConversation('conv-emily-atlas').state, 'closed');
});
