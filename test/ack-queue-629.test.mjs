import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { LocalAgentBridge } from '../src/main/bridge.mjs';
import { SEND_TIMEOUT_MS, CALL_TIMEOUT_MS } from '../tools/mcf-msg.mjs';

// Sofia R1 #629: espera de ack (120s) dentro da fila global travava
// todos os envios e o cliente (timeout 30s) nunca via accepted=true.
// Correcao: fila liberada no deliveryConfirmed, ack esperado fora da
// fila, registro consultavel em GET /v1/message-ack, timeouts > ack.

const delivered = {
  ok: true, composerCleared: true, conversationAdvanced: true,
  messageMatchesLastUserTurn: true, conversationBindingPreserved: true,
  domPresent: true, deliveryConfirmed: true, sendingStatus: false,
  sent: true, url: 'https://muse.ai/thread/teste', userMessageCount: 2,
  lastUserMessageId: 'u2', lastAssistantMessageId: null,
  baselineLastAssistantMessageId: null,
};

function fakePane(state) {
  return {
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => 'https://muse.ai/thread/teste',
    getTitle: () => 'Emily',
    insertText: async () => {},
    loadURL: async () => { state.navigated = true; },
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    executeJavaScript: async script => {
      if (script.includes('MCF_MESSAGE_COMPOSER_READINESS')) {
        return { ok: true, composerPresent: true, composerEditable: true, generationActive: false };
      }
      if (script.includes('const enforceChatMode')) {
        return { ok: true, baseline: { url: 'https://muse.ai/thread/teste', userMessageCount: 1, lastUserMessageId: 'u1', lastAssistantMessageId: null } };
      }
      if (script.includes('MCF_MESSAGE_INSERT_VERIFICATION')) return { ok: true };
      if (script.includes('chat_send_control_not_found')) return { ok: true, method: 'button' };
      if (script.includes('const check = verify') && !script.includes('baselineUrl')) {
        return { ...delivered, ackPresent: state.ackReady };
      }
      if (script.includes('conversationAdvanced')) {
        return state.ackReady
          ? { ...delivered, ackPresent: true, accepted: true, acceptanceEvidence: 'ack_marker' }
          : { ...delivered, ackPresent: false, accepted: false };
      }
      if (script.includes('const expected =')) return { ok: true, composerEmpty: true };
      if (script.includes('MCF_DRAFT_CLEANUP')) return { ok: true, cleaned: true, remainingLength: 0 };
      return { ok: true };
    },
  };
}

async function startBridge(t, state, extra = {}) {
  const wc = fakePane(state);
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: () => wc,
    listPanes: () => [{ id: 'pane-emily-629' }, { id: 'pane-carlos' }],
    openMissionSession: async ({ missionId, agent }) => ({
      ok: true, missionId: String(missionId), agent,
      paneId: 'pane-emily-629', action: 'reuse', wake: false,
      label: 'Emily 629', threadUrl: 'https://muse.ai/thread/teste',
    }),
    captureDir: os.tmpdir(),
    instanceId: 'test-ack-queue',
    wakeBeforeSend: false,
    messageVerifyAttempts: 3,
    messageVerifyPollMs: 1,
    missionAckTimeoutMs: 5000,
    missionAckPollMs: 5,
    ...extra,
  });
  await bridge.start(0);
  t.after(() => bridge.stop());
  const call = async (method, route, body) => {
    const r = await fetch(`http://127.0.0.1:${bridge.port}${route}`, {
      method,
      headers: { Authorization: `Bearer ${bridge.token}`,
        'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };
  return { bridge, call };
}

const waitFor = async (fn, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise(r => setTimeout(r, 5));
  }
  return fn();
};

test('ack wait releases global queue; caller still gets accepted=true', async t => {
  const state = { ackReady: false, navigated: false };
  const { bridge, call } = await startBridge(t, state);

  const sendPromise = call('POST', '/v1/message', {
    missionId: '629', agent: 'emily', from: 'Atlas', message: 'revise',
  });
  // Entrega confirmada, ack pendente: fila livre e ack consultavel.
  assert.equal(await waitFor(() => bridge.getState().pendingAcks === 1), true);
  assert.equal(bridge.getState().busy, false);
  assert.equal(bridge.getState().queueDepth, 0);

  const pending = await call('GET', '/v1/message-ack?pane=pane-emily-629');
  assert.equal(pending.status, 200);
  assert.equal(pending.data.status, 'pending');
  assert.equal(pending.data.deliveryConfirmed, true);
  assert.equal(pending.data.accepted, false);
  const ackMarker = pending.data.ackMarker;
  assert.ok(ackMarker.startsWith('OK-629-EMILY-'));

  // Outra mutacao (outro painel) nao espera o ack: sem
  // mutation_queue_timeout, conclui enquanto ack segue pendente.
  const nav = await call('POST', '/v1/navigate',
    { pane: 'pane-carlos', url: 'https://example.test/' });
  assert.equal(nav.status, 200);
  assert.equal(state.navigated, true);
  assert.equal(bridge.getState().pendingAcks, 1);

  // Ack chega: quem chamou recebe accepted=true na mesma resposta.
  state.ackReady = true;
  const sent = await sendPromise;
  assert.equal(sent.status, 200);
  assert.equal(sent.data.ok, true);
  assert.equal(sent.data.deliveryConfirmed, true);
  assert.equal(sent.data.accepted, true);
  assert.equal(sent.data.ackMarker, ackMarker);
  assert.ok(sent.data.ackStatusUrl.includes('/v1/message-ack'));

  // Registro sobrevive: consulta posterior confirma accepted=true.
  const done = await call('GET',
    `/v1/message-ack?ackMarker=${encodeURIComponent(ackMarker)}`);
  assert.equal(done.data.status, 'accepted');
  assert.equal(done.data.accepted, true);
  assert.equal(bridge.getState().pendingAcks, 0);
});

test('ack timeout keeps consultable record; late ack reconciles', async t => {
  const state = { ackReady: false, navigated: false };
  const { bridge, call } = await startBridge(t, state,
    { missionAckTimeoutMs: 60 });
  const sent = await call('POST', '/v1/message', {
    missionId: '629', agent: 'emily', from: 'Atlas', message: 'revise',
  });
  assert.equal(sent.data.ok, false);
  assert.equal(sent.data.error, 'mission_ack_not_received');
  assert.equal(sent.data.deliveryConfirmed, true);
  assert.equal(sent.data.accepted, false);
  assert.ok(sent.data.ackStatusUrl);
  assert.equal(bridge.getState().busy, false);

  const timedOut = await call('GET', sent.data.ackStatusUrl);
  assert.equal(timedOut.data.status, 'timeout');
  assert.equal(timedOut.data.accepted, false);

  // Ack tardio: status consultavel vira accepted (reconciliador).
  state.ackReady = true;
  const late = await call('GET', sent.data.ackStatusUrl);
  assert.equal(late.data.status, 'accepted');
  assert.equal(late.data.accepted, true);
  const nav = await call('POST', '/v1/navigate',
    { pane: 'pane-carlos', url: 'https://example.test/' });
  assert.equal(nav.status, 200);
});

test('CLI send timeout covers the 120s ack window', () => {
  assert.ok(SEND_TIMEOUT_MS > 120000);
  assert.ok(CALL_TIMEOUT_MS >= 30000);
});
