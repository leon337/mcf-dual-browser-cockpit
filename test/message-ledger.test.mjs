import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  AGENT_CARD_TTL_MS,
  DEFAULT_BACKOFF_SCHEDULE_MS,
  DEFAULT_LEASE_MS,
  MessageLedger,
  ackHash,
  canonicalJson,
  payloadHash,
  sha256Hex,
} from '../src/main/message-ledger.mjs';

const T0 = Date.parse('2026-12-20T16:00:00.000Z');

// Simulated bridge authenticator: opaque token -> bound principal.
// In production this resolution is the bridge's agent<->profile binding;
// callers never declare actor/profile/role themselves.
const PRINCIPALS = {
  'tok-bridge': { agentId: 'bridge', profileId: 'bridge', role: 'bridge' },
  'tok-emily': { agentId: 'emily', profileId: 'profile-emily', role: 'agent' },
  'tok-atlas': { agentId: 'atlas', profileId: 'vision-lab-web', role: 'agent' },
  'tok-atlas-wrong-profile': { agentId: 'atlas', profileId: 'perfil-errado', role: 'agent' },
  'tok-mestre': { agentId: 'mestre', profileId: 'mestre-mcf', role: 'agent' },
  'tok-leandro': { agentId: 'leandro', profileId: 'leandro', role: 'leandro' },
};
const authenticate = (token) => PRINCIPALS[token] || null;

function setup({ dbPath = ':memory:', ...opts } = {}) {
  let now = T0;
  const ledger = new MessageLedger({
    dbPath, now: () => now, authenticate, leaseMs: 10_000, ...opts,
  });
  ledger.registerAgent('tok-bridge', { agentId: 'emily', profileId: 'profile-emily' });
  ledger.registerAgent('tok-bridge', { agentId: 'atlas', profileId: 'vision-lab-web' });
  ledger.registerAgent('tok-bridge', { agentId: 'mestre', profileId: 'mestre-mcf' });
  ledger.registerAgent('tok-bridge', { agentId: 'leandro', profileId: 'leandro' });
  ledger.openConversation('tok-bridge', {
    id: 'conv-emily-atlas', participants: ['emily', 'atlas'],
  });
  ledger.openConversation('tok-bridge', {
    id: 'conv-atlas-mestre', participants: ['atlas', 'mestre'],
  });
  return {
    ledger,
    setNow(ms) { now = ms; },
    enqueue(id, overrides = {}, auth = 'tok-emily') {
      return ledger.enqueue(auth, {
        id,
        conversationId: 'conv-emily-atlas',
        toAgent: 'atlas',
        payload: { objetivo: 'rodada', id },
        deadline: new Date(T0 + 60_000).toISOString(),
        ...overrides,
      });
    },
  };
}

function deliver(ledger, id) {
  ledger.dispatch('tok-bridge', id, { observedProfileId: 'vision-lab-web' });
  ledger.markDeliveredUnacked('tok-bridge', id);
}

// The recipient computes the ack hash themselves; the ledger never does.
function ack(ledger, id, performative, auth = 'tok-atlas') {
  const message = ledger.getMessage(id);
  return ledger.transition(auth, id, performative, {
    ackHash: ackHash({
      id, payloadHash: message.payload_hash, performative,
      fromAgent: message.from_agent, toAgent: message.to_agent,
    }),
  });
}

test('hash canonizado estrito: sem colisões por campo volátil ou valor lossy', () => {
  assert.equal(payloadHash({ b: 2, a: 1 }), payloadHash({ a: 1, b: 2 }));
  assert.notEqual(payloadHash({ x: 1, ts: 1 }), payloadHash({ x: 1 }));
  assert.notEqual(payloadHash({ a: { ts: 1 } }), payloadHash({ a: {} }));
  assert.notEqual(payloadHash({ x: 1 }), payloadHash({ x: '1' }));
  assert.notEqual(payloadHash({ x: -0 }), payloadHash({ x: 0 }));
  assert.throws(() => payloadHash({ x: Number.NaN }), /non-finite/);
  assert.throws(() => payloadHash({ x: undefined }), /undefined/);
  assert.throws(() => payloadHash({ x: new Date(0) }), /non-plain/);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

test('ack_hash segue a fórmula arbitrada D4 do Mestre', () => {
  const hash = payloadHash({ objetivo: 'x' });
  assert.equal(
    ackHash({
      id: 'm1', payloadHash: hash, performative: 'accepted',
      fromAgent: 'emily', toAgent: 'atlas',
    }),
    sha256Hex(`m1|${hash}|accepted|emily|atlas`),
  );
  // Sem de/para não há ack_hash válido; trocar os agentes muda o hash.
  assert.throws(
    () => ackHash({ id: 'm1', payloadHash: hash, performative: 'accepted' }),
    /requires fromAgent and toAgent/,
  );
  assert.notEqual(
    ackHash({ id: 'm1', payloadHash: hash, performative: 'accepted', fromAgent: 'atlas', toAgent: 'emily' }),
    sha256Hex(`m1|${hash}|accepted|emily|atlas`),
  );
});

test('defaults arbitrados: lease 10min, backoff 5/15/45s, Agent Card TTL 15min', () => {
  assert.equal(DEFAULT_LEASE_MS, 600_000);
  assert.deepEqual([...DEFAULT_BACKOFF_SCHEDULE_MS], [5_000, 15_000, 45_000]);
  assert.equal(AGENT_CARD_TTL_MS, 900_000);
  const ledger = new MessageLedger({ authenticate });
  assert.equal(ledger.leaseMs, 600_000);
  assert.deepEqual(ledger.backoffScheduleMs, [5_000, 15_000, 45_000]);
  ledger.close();
});

test('Agent Card versionado com TTL: expirado falha fechado, refresh reabre', () => {
  const { ledger, enqueue, setNow } = setup();
  const card = ledger.getAgentCard('atlas');
  assert.equal(card.version, '1.0');
  assert.equal(card.expired, false);
  assert.equal(
    Date.parse(card.expiresAt) - Date.parse(card.issuedAt),
    AGENT_CARD_TTL_MS,
  );
  enqueue('m1');
  deliver(ledger, 'm1');
  setNow(T0 + AGENT_CARD_TTL_MS + 1);
  assert.equal(ledger.getAgentCard('atlas').expired, true);
  assert.throws(() => enqueue('m2'), /no fresh Agent Card/);
  assert.throws(() => ack(ledger, 'm1', 'accepted'), /no fresh Agent Card/);
  // Bridge re-registra (refresh) com nova versão; fluxo volta.
  ledger.registerAgent('tok-bridge', {
    agentId: 'atlas', profileId: 'vision-lab-web', cardVersion: '1.1',
    capabilities: ['ack-semantico'],
  });
  ledger.registerAgent('tok-bridge', { agentId: 'emily', profileId: 'profile-emily' });
  assert.equal(ledger.getAgentCard('atlas').version, '1.1');
  assert.deepEqual(ledger.getAgentCard('atlas').capabilities, ['ack-semantico']);
  // m1 venceu o deadline de 60s durante o TTL; novo fluxo com prazo novo.
  const sent = enqueue('m3', { deadline: new Date(T0 + AGENT_CARD_TTL_MS + 120_000).toISOString() });
  assert.equal(sent.status, 'queued');
});

test('enums estritos de risk/performative e observedProfileId obrigatório', () => {
  const { ledger, enqueue } = setup();
  assert.throws(() => enqueue('x1', { risk: 't2' }), /risk must be one of/);
  assert.throws(() => enqueue('x2', { risk: 'T3' }), /risk must be one of/);
  assert.throws(() => enqueue('x3', { performative: 'Request' }), /performative must be/);
  assert.throws(() => enqueue('x4', { performative: 'explode' }), /performative must be/);
  assert.equal(enqueue('ok', { risk: 'T0', performative: 'inform' }).status, 'queued');
  assert.throws(() => ledger.dispatch('tok-bridge', 'ok'), /observed recipient profile/);
  assert.equal(ledger.getMessage('ok').state, 'queued');
  assert.equal(
    ledger.dispatch('tok-bridge', 'ok', { observedProfileId: 'vision-lab-web' }).status,
    'dispatching',
  );
});

test('autoridade nunca declarada: token forjado, papel errado e T2 sem Leandro autenticado', () => {
  const { ledger, enqueue } = setup();
  assert.throws(() => enqueue('m1', {}, 'tok-forjado'), /invalid auth token/);
  assert.throws(() => enqueue('m1', {}, null), /invalid auth token/);
  assert.throws(
    () => ledger.registerAgent('tok-emily', { agentId: 'x', profileId: 'y' }),
    /role agent cannot/,
  );
  // authorizedBy declarado não vale nada; só principal Leandro autenticado.
  assert.equal(enqueue('t2a', { risk: 'T2', authorizedBy: 'leandro_direct' }).message.state, 'input_required');
  assert.throws(
    () => enqueue('t2', { risk: 'T2', approvalAuth: 'tok-emily' }),
    /role agent cannot|T2 requires/,
  );
  assert.equal(
    enqueue('t2', { risk: 'T2', approvalAuth: 'tok-leandro' }).status,
    'queued',
  );
  // Remetente deriva do token: emily não enfileira "como atlas".
  const sent = enqueue('m2');
  assert.equal(sent.message.from_agent, 'emily');
  // Agente não despacha; bridge não dá ack semântico.
  assert.throws(() => ledger.dispatch('tok-emily', 'm2'), /only the bridge/);
  deliver(ledger, 'm2');
  assert.throws(() => ack(ledger, 'm2', 'accepted', 'tok-bridge'), /ack from bridge/);
  assert.throws(() => ack(ledger, 'm2', 'accepted', 'tok-emily'), /ack from emily/);
  assert.throws(() => ack(ledger, 'm2', 'accepted', 'tok-atlas-wrong-profile'), /not bound/);
  // Ack sem hash fornecido pelo destinatário é recusado.
  assert.throws(
    () => ledger.transition('tok-atlas', 'm2', 'accepted', {}),
    /ack must carry/,
  );
  assert.equal(ledger.getMessage('m2').state, 'delivered_unacked');
  ack(ledger, 'm2', 'accepted');
  assert.equal(ledger.getMessage('m2').state, 'accepted');
});

test('idempotência compara o envelope inteiro, não só id+payload', () => {
  const { ledger, enqueue } = setup();
  assert.equal(enqueue('m1').status, 'queued');
  assert.equal(enqueue('m1').status, 'duplicate_suppressed');
  // Mesmo id+payload, outra conversa: quarentena, nunca supressão.
  assert.equal(
    enqueue('m1', { conversationId: 'conv-atlas-mestre' }).status,
    'quarantined',
  );
  // Mesmo id+payload, outro destinatário: quarentena.
  assert.equal(enqueue('m1', { toAgent: 'mestre' }).status, 'quarantined');
  // Mesmo id, payload diferente: quarentena.
  assert.equal(enqueue('m1', { payload: { objetivo: 'outro' } }).status, 'quarantined');
  assert.equal(ledger.getMessage('m1').state, 'queued');
  assert.equal(ledger.getMessage('m1').conversation_id, 'conv-emily-atlas');
});

test('payload nunca persistido nem exportado', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcf-ledger-'));
  const dbPath = join(dir, 'ledger.sqlite3');
  try {
    const { ledger, enqueue } = setup({ dbPath });
    enqueue('m1', { payload: { segredo: 'NAO-PERSISTIR-12345' }, payloadRef: 'ref-externa-1' });
    const exported = ledger.exportJsonl();
    assert.ok(!exported.includes('NAO-PERSISTIR-12345'));
    assert.ok(exported.includes('ref-externa-1'));
    ledger.close();
    for (const file of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, file));
      assert.ok(!bytes.includes('NAO-PERSISTIR-12345'), `payload vazou em ${file}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('events com cadeia de hashes detecta adulteração; state hash reproduzível', () => {
  const { ledger, enqueue } = setup();
  enqueue('m1');
  deliver(ledger, 'm1');
  ack(ledger, 'm1', 'accepted');
  assert.equal(ledger.verifyChain().ok, true);
  const hashBefore = ledger.stateHash();
  const rebuilt = ledger.rebuildProjections();
  assert.equal(rebuilt.stateHash, hashBefore);
  // Adultera um evento direto no banco: a cadeia quebra no seq adulterado.
  ledger.db.prepare("UPDATE events SET actor_agent = 'mallory' WHERE ledger_seq = 2").run();
  const verdict = ledger.verifyChain();
  assert.equal(verdict.ok, false);
  assert.equal(verdict.atSeq, 2);
});

test('prazo imposto: enqueue vencido, dispatch vencido e ack tardio expired_ack', () => {
  const { ledger, enqueue, setNow } = setup();
  assert.throws(
    () => enqueue('tarde', { deadline: new Date(T0 - 1).toISOString() }),
    /already passed/,
  );
  enqueue('m1');
  deliver(ledger, 'm1');
  setNow(T0 + 61_000);
  assert.throws(() => ack(ledger, 'm1', 'accepted'), /expired_ack|after deadline/);
  assert.equal(ledger.getMessage('m1').state, 'expired');
  assert.ok(ledger.listEvents().some((e) => e.event_type === 'expired_ack'));

  const second = setup();
  second.enqueue('m2');
  second.setNow(T0 + 61_000);
  assert.throws(() => second.ledger.dispatch('tok-bridge', 'm2'), /expired before dispatch/);
  assert.equal(second.ledger.getMessage('m2').state, 'expired');
});

test('tentativas com teto e backoff', () => {
  const { ledger, enqueue, setNow } = setup({ maxAttempts: 2, backoffScheduleMs: [1_000] });
  enqueue('m1');
  ledger.dispatch('tok-bridge', 'm1', { observedProfileId: 'vision-lab-web' });
  const requeued = ledger.reconcile('tok-bridge', 'm1', 'not_found');
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.message.attempts, 1);
  assert.throws(() => ledger.dispatch('tok-bridge', 'm1'), /retry_backoff|not before/);
  setNow(T0 + 1_001);
  ledger.dispatch('tok-bridge', 'm1', { observedProfileId: 'vision-lab-web' });
  const exhausted = ledger.reconcile('tok-bridge', 'm1', 'not_found');
  assert.equal(exhausted.status, 'failed_closed');
  assert.equal(exhausted.message.attempts, 2);
});

test('lease do bastão distinto do deadline, renova em working, expira para uncertain', () => {
  const { ledger, enqueue, setNow } = setup();
  enqueue('m1'); // deadline T0+60s, leaseMs 10s
  deliver(ledger, 'm1');
  ack(ledger, 'm1', 'accepted');
  let conv = ledger.getConversation('conv-emily-atlas');
  assert.equal(conv.turn_holder, 'atlas');
  assert.equal(conv.lease_expires_at, new Date(T0 + 10_000).toISOString());
  setNow(T0 + 5_000);
  ack(ledger, 'm1', 'working');
  conv = ledger.getConversation('conv-emily-atlas');
  assert.equal(conv.lease_expires_at, new Date(T0 + 15_000).toISOString());
  // Sweep antes do lease renovado: nada acontece, mesmo passado o lease inicial.
  setNow(T0 + 11_000);
  assert.deepEqual(ledger.sweepDeadlines('tok-bridge'), []);
  setNow(T0 + 16_000);
  assert.deepEqual(ledger.sweepDeadlines('tok-bridge'), [{ id: 'm1', toState: 'uncertain' }]);
  assert.equal(ledger.getConversation('conv-emily-atlas').turn_holder, 'atlas');
});

test('input_required devolve o bastão ao remetente; working devolve ao destinatário', () => {
  const { ledger, enqueue } = setup();
  enqueue('m1');
  deliver(ledger, 'm1');
  ack(ledger, 'm1', 'accepted');
  ack(ledger, 'm1', 'input_required');
  assert.equal(ledger.getConversation('conv-emily-atlas').turn_holder, 'emily');
  ack(ledger, 'm1', 'working');
  assert.equal(ledger.getConversation('conv-emily-atlas').turn_holder, 'atlas');
  ack(ledger, 'm1', 'completed');
  assert.equal(ledger.getConversation('conv-emily-atlas').turn_holder, null);
});

test('seq contíguo, uma em voo por conversa, conversas em paralelo', () => {
  const { ledger, enqueue } = setup();
  assert.equal(enqueue('a1').message.seq, 1);
  assert.equal(enqueue('a2').message.seq, 2);
  const b1 = ledger.enqueue('tok-atlas', {
    id: 'b1', conversationId: 'conv-atlas-mestre', toAgent: 'mestre',
    payload: { objetivo: 'paralela' },
  });
  assert.equal(b1.message.seq, 1);
  deliver(ledger, 'a1');
  assert.throws(() => ledger.dispatch('tok-bridge', 'a2', { observedProfileId: 'vision-lab-web' }), /in-flight/);
  assert.equal(
    ledger.dispatch('tok-bridge', 'b1', { observedProfileId: 'mestre-mcf' }).status,
    'dispatching',
  );
});

test('transições inválidas, perfil observado divergente e cancelamentos', () => {
  const { ledger, enqueue } = setup();
  enqueue('m1');
  assert.throws(() => ack(ledger, 'm1', 'accepted'), /not a legal transition/);
  assert.equal(
    ledger.dispatch('tok-bridge', 'm1', { observedProfileId: 'perfil-de-outro' }).status,
    'failed_closed',
  );

  enqueue('pre');
  assert.throws(
    () => ledger.transition('tok-atlas', 'pre', 'cancelled'),
    /pre-ack cancellation/,
  );
  ledger.transition('tok-emily', 'pre', 'cancelled');

  enqueue('post');
  deliver(ledger, 'post');
  ack(ledger, 'post', 'accepted');
  assert.throws(
    () => ledger.transition('tok-emily', 'post', 'cancelled'),
    /post-ack cancellation/,
  );
  ledger.transition('tok-atlas', 'post', 'cancelled');
  assert.equal(ledger.getMessage('post').state, 'cancelled');
});

test('expiração pré-ack pelo sweep; superseded; fechamento com pendência recusado', () => {
  const { ledger, enqueue, setNow } = setup();
  enqueue('old');
  enqueue('new', { supersedes: 'old' });
  assert.equal(ledger.getMessage('old').state, 'superseded');
  assert.throws(() => ledger.closeConversation('tok-bridge', 'conv-emily-atlas'), /non-terminal/);
  setNow(T0 + 61_000);
  assert.deepEqual(ledger.sweepDeadlines('tok-bridge'), [{ id: 'new', toState: 'expired' }]);
  ledger.closeConversation('tok-bridge', 'conv-emily-atlas');
  assert.equal(ledger.getConversation('conv-emily-atlas').state, 'closed');
});

test('restart simulado preserva estado, cadeia e reconcilia', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcf-ledger-'));
  const dbPath = join(dir, 'ledger.sqlite3');
  try {
    const first = setup({ dbPath });
    first.enqueue('m1');
    first.ledger.dispatch('tok-bridge', 'm1', { observedProfileId: 'vision-lab-web' });
    first.ledger.close();

    const ledger = new MessageLedger({
      dbPath, now: () => T0 + 5_000, authenticate, leaseMs: 10_000,
    });
    assert.equal(ledger.getMessage('m1').state, 'dispatching');
    assert.equal(ledger.verifyChain().ok, true);
    assert.equal(ledger.reconcile('tok-bridge', 'm1', 'ambiguous').status, 'uncertain');
    assert.equal(ledger.reconcile('tok-bridge', 'm1', 'found_in_pane').status, 'delivered_unacked');
    ack(ledger, 'm1', 'accepted');
    assert.equal(ledger.getMessage('m1').state, 'accepted');
    ledger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concorrência: duas instâncias no mesmo arquivo, seq íntegro, sem database is locked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcf-ledger-'));
  const dbPath = join(dir, 'ledger.sqlite3');
  try {
    const first = setup({ dbPath });
    const second = new MessageLedger({
      dbPath, now: () => T0, authenticate, leaseMs: 10_000,
    });
    const busy = second.db.prepare('PRAGMA busy_timeout').get();
    assert.ok(Number(Object.values(busy)[0]) >= 1_000);
    for (let i = 1; i <= 10; i += 1) {
      const writer = i % 2 ? first.ledger : second;
      const result = writer.enqueue('tok-emily', {
        id: `c${i}`, conversationId: 'conv-emily-atlas', toAgent: 'atlas',
        payload: { i }, deadline: new Date(T0 + 60_000).toISOString(),
      });
      assert.equal(result.message.seq, i);
    }
    assert.equal(second.verifyChain().ok, true);
    first.ledger.close();
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
