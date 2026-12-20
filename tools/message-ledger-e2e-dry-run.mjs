// Dry-run simulado do E2E triângulo Emily–Atlas–Mestre.
// NENHUM painel vivo, bridge ou cockpit é tocado: painéis são fakes em
// memória e o ledger roda num SQLite temporário. Serve para auditar o
// desenho do E2E antes de qualquer fiação (gate do Leandro).
//
// Uso: node tools/message-ledger-e2e-dry-run.mjs
// Saída: JSON com métricas; exit != 0 se qualquer critério falhar.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MessageLedger, ackHash } from '../src/main/message-ledger.mjs';

const T0 = Date.parse('2026-12-20T17:00:00.000Z');
let now = T0;
const advance = (ms) => { now += ms; };

const PRINCIPALS = {
  'tok-bridge': { agentId: 'bridge', profileId: 'bridge', role: 'bridge' },
  'tok-emily': { agentId: 'emily', profileId: 'muse-emily', role: 'agent' },
  'tok-atlas': { agentId: 'atlas', profileId: 'vision-lab-web', role: 'agent' },
  'tok-mestre': { agentId: 'mestre', profileId: 'mestre-mcf', role: 'agent' },
};
const authenticate = (token) => PRINCIPALS[token] || null;
const tokenOf = (agent) => `tok-${agent}`;

// Painéis fake: bolhas visíveis + estado suspenso, como no cockpit.
const panes = {
  emily: { profileId: 'muse-emily', suspended: false, bubbles: [] },
  atlas: { profileId: 'vision-lab-web', suspended: false, bubbles: [] },
  mestre: { profileId: 'mestre-mcf', suspended: false, bubbles: [] },
};

const dir = mkdtempSync(join(tmpdir(), 'mcf-e2e-dry-'));
const dbPath = join(dir, 'ledger.sqlite3');
let ledger = new MessageLedger({ dbPath, now: () => now, authenticate });

for (const [agentId, pane] of Object.entries(panes)) {
  ledger.registerAgent('tok-bridge', {
    agentId, profileId: pane.profileId, cardVersion: '1.0',
    capabilities: ['ack-semantico'],
  });
}
const pairs = [
  ['emily', 'atlas'],
  ['atlas', 'mestre'],
  ['mestre', 'emily'],
];
for (const [from, to] of pairs) {
  ledger.openConversation('tok-bridge', {
    id: `conv-${from}-${to}`, participants: [from, to], missionId: 'e2e-triangulo-dry',
  });
}

const metrics = {
  messagesCompleted: 0,
  duplicateSuppressed: 0,
  wakes: 0,
  ackLatenciesMs: [],
  restart: null,
  negatives: {},
};

function recipientAck(id, performative) {
  const message = ledger.getMessage(id);
  return ledger.transition(tokenOf(message.to_agent), id, performative, {
    ackHash: ackHash({
      id,
      payloadHash: message.payload_hash,
      performative,
      fromAgent: message.from_agent,
      toAgent: message.to_agent,
    }),
  });
}

// Dispatcher simulado: wake-before-send, bolha única no painel fake,
// delivered_unacked (transporte) != accepted (prova semântica).
function dispatchToPane(id) {
  const message = ledger.getMessage(id);
  const pane = panes[message.to_agent];
  if (pane.suspended) {
    pane.suspended = false; // wake-before-send
    metrics.wakes += 1;
    advance(3_000);
  }
  ledger.dispatch('tok-bridge', id, { observedProfileId: pane.profileId });
  if (!pane.bubbles.includes(id)) pane.bubbles.push(id);
  ledger.markDeliveredUnacked('tok-bridge', id);
}

function completeMessage(id, { ackDelayMs = 2_000 } = {}) {
  const dispatchedAt = now;
  advance(ackDelayMs);
  recipientAck(id, 'accepted');
  metrics.ackLatenciesMs.push(now - dispatchedAt);
  advance(1_000);
  recipientAck(id, 'working');
  advance(1_000);
  recipientAck(id, 'completed');
  metrics.messagesCompleted += 1;
}

try {
  for (let cycle = 1; cycle <= 3; cycle += 1) {
    for (const [from, to] of pairs) {
      const id = `e2e-c${cycle}-${from}-${to}`;
      const envelope = {
        id,
        conversationId: `conv-${from}-${to}`,
        toAgent: to,
        performative: 'request',
        risk: 'T1',
        payload: { objetivo: `ciclo ${cycle}`, de: from, para: to },
        deadline: new Date(now + 120_000).toISOString(),
      };
      const sent = ledger.enqueue(tokenOf(from), envelope);
      assert.equal(sent.status, 'queued');
      assert.equal(sent.message.seq, cycle);

      if (cycle === 1 && from === 'emily') {
        // Falha injetada: reenvio do mesmo id/envelope.
        const resent = ledger.enqueue(tokenOf(from), envelope);
        assert.equal(resent.status, 'duplicate_suppressed');
        metrics.duplicateSuppressed += 1;
      }
      if (cycle === 2 && to === 'mestre') {
        panes.mestre.suspended = true; // painel suspenso
      }

      dispatchToPane(id);

      if (cycle === 3 && from === 'emily') {
        // Falha injetada: restart do dispatcher com ack pendente.
        const hashBefore = ledger.stateHash();
        ledger.close();
        ledger = new MessageLedger({ dbPath, now: () => now, authenticate });
        const chain = ledger.verifyChain();
        metrics.restart = {
          chainOk: chain.ok,
          stateHashEqual: ledger.stateHash() === hashBefore,
          stateAfterRestart: ledger.getMessage(id).state,
        };
        assert.equal(chain.ok, true);
        assert.equal(metrics.restart.stateHashEqual, true);
        // Reconciliação por inspeção do painel fake: bolha presente.
        const observed = panes[to].bubbles.includes(id) ? 'found_in_pane' : 'not_found';
        assert.equal(ledger.reconcile('tok-bridge', id, observed).status, 'delivered_unacked');
      }

      // Ack atrasado no ciclo 2 (45s, dentro do deadline de 120s).
      completeMessage(id, {
        ackDelayMs: cycle === 2 && from === 'mestre' ? 45_000 : 2_000,
      });
    }
  }

  // Negativo 1: perfil observado errado no dispatch -> failed_closed.
  ledger.enqueue('tok-emily', {
    id: 'e2e-neg-perfil', conversationId: 'conv-emily-atlas', toAgent: 'atlas',
    payload: { objetivo: 'negativo perfil' },
    deadline: new Date(now + 120_000).toISOString(),
  });
  const wrongProfile = ledger.dispatch('tok-bridge', 'e2e-neg-perfil', {
    observedProfileId: 'perfil-de-outro-agente',
  });
  metrics.negatives.wrongProfile = wrongProfile.status;
  assert.equal(wrongProfile.status, 'failed_closed');
  assert.ok(!panes.atlas.bubbles.includes('e2e-neg-perfil'));

  // Negativo 2: ack depois do deadline -> expired_ack, mensagem expirada.
  ledger.enqueue('tok-emily', {
    id: 'e2e-neg-expirada', conversationId: 'conv-emily-atlas', toAgent: 'atlas',
    payload: { objetivo: 'negativo expirada' },
    deadline: new Date(now + 5_000).toISOString(),
  });
  dispatchToPane('e2e-neg-expirada');
  advance(6_000);
  assert.throws(() => recipientAck('e2e-neg-expirada', 'accepted'), /after deadline/);
  metrics.negatives.expiredAck = ledger.getMessage('e2e-neg-expirada').state;
  assert.equal(metrics.negatives.expiredAck, 'expired');

  const bubblesTotal = Object.values(panes).reduce((n, p) => n + p.bubbles.length, 0);
  const duplicateBubbles = Object.values(panes)
    .reduce((n, p) => n + (p.bubbles.length - new Set(p.bubbles).size), 0);
  const sortedLatencies = [...metrics.ackLatenciesMs].sort((a, b) => a - b);
  const p95 = sortedLatencies[Math.min(
    sortedLatencies.length - 1, Math.ceil(sortedLatencies.length * 0.95) - 1,
  )];

  const summary = {
    dryRun: true,
    livePanelsTouched: false,
    cycles: 3,
    messagesCompleted: metrics.messagesCompleted,
    bubblesTotal,
    duplicateBubbles,
    duplicateSuppressed: metrics.duplicateSuppressed,
    wakes: metrics.wakes,
    ackLatenciesMs: metrics.ackLatenciesMs,
    ackP95Ms: p95,
    restart: metrics.restart,
    negatives: metrics.negatives,
    chainOk: ledger.verifyChain().ok,
    stateHash: ledger.stateHash(),
    events: ledger.listEvents().length,
  };

  // Critérios mensuráveis do desenho (limiares propostos p/ arbitragem).
  assert.equal(summary.messagesCompleted, 9);
  assert.equal(summary.duplicateBubbles, 0);
  assert.equal(summary.duplicateSuppressed, 1);
  assert.equal(summary.wakes, 1);
  assert.ok(summary.ackP95Ms <= 60_000, `ack p95 ${summary.ackP95Ms}ms > 60s`);
  assert.equal(summary.chainOk, true);

  console.log(JSON.stringify(summary, null, 2));
} finally {
  try { ledger.close(); } catch { /* já fechado */ }
  rmSync(dir, { recursive: true, force: true });
}
