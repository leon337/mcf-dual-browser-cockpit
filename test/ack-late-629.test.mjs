import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { LocalAgentBridge } from '../src/main/bridge.mjs';
import { detectAckMarker } from '../src/main/message-dom.mjs';
import {
  buildMissionEnvelope, planMissionSessionOpen,
  MISSION_ACK_WINDOW_MS, MISSION_ACK_SEND_TIMEOUT_MS,
  MISSION_ACK_BRIDGE_TIMEOUT_MS,
} from '../src/main/mission-sessions.mjs';
import { SEND_TIMEOUT_MS, pollAckStatus } from '../tools/mcf-msg.mjs';

// #629 ack tardio: ao vivo, 3/3 chamadores receberam
// mission_ack_not_received (~124-128s) e o marcador apareceu depois no
// DOM, mas GET /v1/message-ack ficou timeout/accepted=false. Causas:
// fallback de deteccao exigia marcador ausente da bolha do usuario
// (o envelope o contem), reconciliacao exigia deliveryConfirmed
// recalculado, e status sem pendente nao sondava o DOM.

const MARKER = 'OK-629-EMILY-ABC12345';

test('detectAckMarker: envelope do usuario nao mascara ack do assistente', () => {
  const userText = `Ack obrigatorio: responda com o marcador ${MARKER}`;
  // So o envelope: sem ack.
  assert.equal(detectAckMarker({
    marker: MARKER, bodyText: userText, userText,
  }), false);
  // Envelope + resposta com o marcador: ack presente.
  assert.equal(detectAckMarker({
    marker: MARKER, bodyText: `${userText}\n${MARKER}`, userText,
  }), true);
  // Turno de assistente identificado (ChatGPT) dispensa contagem.
  assert.equal(detectAckMarker({
    marker: MARKER, assistantTexts: [MARKER], bodyText: '', userText,
  }), true);
  // Marcador so no rascunho do composer nao e ack.
  assert.equal(detectAckMarker({
    marker: MARKER, bodyText: `${userText}\n${MARKER}`, userText,
    composerText: MARKER,
  }), false);
  // Bolha do usuario fora do DOM virtualizado, ack visivel: presente.
  assert.equal(detectAckMarker({
    marker: MARKER, bodyText: MARKER, userText: '',
  }), true);
  assert.equal(detectAckMarker({ marker: null, bodyText: MARKER }), false);
});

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
    loadURL: async () => {},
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
        // Sonda de reconciliacao.
        return { ...delivered,
          deliveryConfirmed: state.reconcileDelivery !== false,
          ackPresent: state.ackReady };
      }
      if (script.includes('const detectAckMarker')
          && !script.includes('conversationAdvanced')) {
        // Sonda direta do marcador (status sem pendente).
        return state.ackReady;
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

async function startBridge(t, state) {
  const wc = fakePane(state);
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: () => wc,
    listPanes: () => [{ id: 'pane-emily-629' }],
    openMissionSession: async ({ missionId, agent }) => ({
      ok: true, missionId: String(missionId), agent,
      paneId: 'pane-emily-629', action: 'reuse', wake: false,
      label: 'Emily 629', threadUrl: 'https://muse.ai/thread/teste',
    }),
    captureDir: os.tmpdir(),
    instanceId: 'test-ack-late',
    wakeBeforeSend: false,
    messageVerifyAttempts: 3,
    messageVerifyPollMs: 1,
    missionAckTimeoutMs: 60,
    missionAckPollMs: 5,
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

async function sendAndTimeout(call) {
  const sent = await call('POST', '/v1/message', {
    missionId: '629', agent: 'emily', from: 'Atlas', message: 'revise',
  });
  assert.equal(sent.data.error, 'mission_ack_not_received');
  assert.equal(sent.data.accepted, false);
  assert.ok(sent.data.ackStatusUrl);
  return sent.data;
}

test('ack tardio apos acknowledge do operador reconcilia no status', async t => {
  const state = { ackReady: false, reconcileDelivery: true };
  const { bridge, call } = await startBridge(t, state);
  const sent = await sendAndTimeout(call);

  const timedOut = await call('GET', sent.ackStatusUrl);
  assert.equal(timedOut.data.status, 'timeout');
  assert.equal(bridge.getState().pendingAcks, 1);
  assert.equal(bridge.hasPendingDelivery('pane-emily-629'), true);

  // Operador inspeciona e reconhece a incerteza: pendente limpo.
  const acked = await call('POST', '/v1/message-recovery/acknowledge',
    { pane: 'pane-emily-629', confirm: true });
  assert.equal(acked.data.ok, true);

  // Marcador aparece depois: status re-verifica o DOM e aceita,
  // mesmo sem pendente registrado (antes: timeout para sempre).
  state.ackReady = true;
  const late = await call('GET', sent.ackStatusUrl);
  assert.equal(late.data.status, 'accepted');
  assert.equal(late.data.accepted, true);
  assert.equal(late.data.acceptanceEvidence, 'ack_marker_late');
  assert.equal(bridge.getState().pendingAcks, 0);
  assert.equal(bridge.hasPendingDelivery('pane-emily-629'), false);
});

test('ack presente aceita mesmo sem deliveryConfirmed recalculado', async t => {
  const state = { ackReady: false, reconcileDelivery: false };
  const { call } = await startBridge(t, state);
  const sent = await sendAndTimeout(call);

  state.ackReady = true;
  const late = await call('GET', sent.ackStatusUrl);
  assert.equal(late.data.status, 'accepted');
  assert.equal(late.data.accepted, true);
  assert.equal(late.data.deliveryConfirmed, true);
});

test('timeouts coerentes servidor < CLI < bridge; CLI poll obtem accepted', async () => {
  assert.equal(MISSION_ACK_WINDOW_MS, 180000);
  assert.ok(SEND_TIMEOUT_MS > MISSION_ACK_WINDOW_MS);
  assert.equal(SEND_TIMEOUT_MS, MISSION_ACK_SEND_TIMEOUT_MS);
  assert.ok(MISSION_ACK_BRIDGE_TIMEOUT_MS > SEND_TIMEOUT_MS);

  let calls = 0;
  const ack = await pollAckStatus(async () => {
    calls += 1;
    return calls < 3
      ? { status: 'timeout', accepted: false }
      : { status: 'accepted', accepted: true };
  }, MARKER, { windowMs: 1000, intervalMs: 1 });
  assert.equal(ack.accepted, true);
  assert.equal(calls, 3);

  const expired = await pollAckStatus(
    async () => ({ status: 'timeout', accepted: false }),
    MARKER, { windowMs: 5, intervalMs: 1 });
  assert.equal(expired.accepted, false);
});

test('B2/B3/B4: perfil canonico, guardas de eviccao, envelope honesto', () => {
  // B2: agente sem perfil canonico nao ganha identidade via profileId.
  const unknown = planMissionSessionOpen({
    missionId: '629', agent: 'ricardo', profileId: 'ricardo-mcf',
    panes: [], sessions: [],
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'agent_profile_unknown');

  // B2: painel com missionId/agent em perfil alheio nao e o par.
  const foreign = {
    id: 'pane-foreign', profileId: 'carlos-mcf', label: 'x',
    missionId: '629', agent: 'emily', suspended: false,
    url: 'https://muse.ai/thread/abc', lastUsedAt: null,
    resumedAt: null,
  };
  const plan = planMissionSessionOpen({
    missionId: '629', agent: 'emily', panes: [foreign], sessions: [],
  });
  assert.equal(plan.action, 'create');

  // B3: painel de missao suspenso com ack pendente nao evicta.
  const fillers = Array.from({ length: 15 }, (_, i) => ({
    id: `pane-fill-${i}`, profileId: `profile-${i}`, label: 'x',
    missionId: null, agent: null, suspended: true,
    url: 'https://muse.ai/thread/abc', lastUsedAt: null,
    resumedAt: null,
  }));
  const guarded = {
    id: 'pane-guarded', profileId: 'carlos-mcf', label: 'x',
    missionId: '600', agent: 'carlos', suspended: true,
    pendingDelivery: true,
    url: 'https://muse.ai/thread/abc', lastUsedAt: null,
    resumedAt: null,
  };
  const blocked = planMissionSessionOpen({
    missionId: '629', agent: 'emily',
    panes: [...fillers, guarded], sessions: [],
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'pane_limit_reached');

  // B4: sem from, envelope nao assume Atlas.
  const envelope = buildMissionEnvelope({ missionId: '629', message: 'oi' });
  assert.match(envelope, /Remetente: remetente não identificado/);
  assert.doesNotMatch(envelope, /\[Atlas · MCF Multichat\]/);
});
