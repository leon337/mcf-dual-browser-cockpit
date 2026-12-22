import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { LocalAgentBridge } from '../src/main/bridge.mjs';
import { normalizePaneTarget } from '../src/main/bridge-http.mjs';
import { buildMissionEnvelope, profileForAgent, validateSender } from '../src/main/mission-sessions.mjs';
import { parseArgs } from '../tools/mcf-msg.mjs';

// P0 #629: domPresent != deliveryConfirmed != accepted. Relay de missao
// exige ack com marcador; sem ack, pendente reconciliavel, nunca sucesso.
function fakePane(verifications) {
  let call = 0;
  return {
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => 'https://muse.ai/thread/teste',
    getTitle: () => 'Emily',
    insertText: async () => {},
    executeJavaScript: async script => {
      if (script.includes('MCF_MESSAGE_COMPOSER_READINESS')) {
        return { ok: true, composerPresent: true, composerEditable: true, generationActive: false };
      }
      if (script.includes('const enforceChatMode')) {
        return { ok: true, baseline: { url: 'https://muse.ai/thread/teste', userMessageCount: 1, lastUserMessageId: 'u1', lastAssistantMessageId: null } };
      }
      if (script.includes('MCF_MESSAGE_INSERT_VERIFICATION')) return { ok: true };
      if (script.includes('chat_send_control_not_found')) return { ok: true, method: 'button' };
      if (script.includes('conversationAdvanced')) {
        const v = verifications[Math.min(call, verifications.length - 1)];
        call += 1;
        return v;
      }
      if (script.includes('const expected =')) return { ok: true, composerEmpty: true };
      if (script.includes('MCF_DRAFT_CLEANUP')) return { ok: true, cleaned: true, remainingLength: 0 };
      return { ok: true };
    },
  };
}

function bridgeWith(wc, extra = {}) {
  return new LocalAgentBridge({
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: () => wc,
    listPanes: () => [{ id: 'pane-emily-629' }, { id: 'pane-carlos' }],
    captureDir: os.tmpdir(),
    instanceId: 'test-p0',
    wakeBeforeSend: false,
    messageVerifyAttempts: 3,
    messageVerifyPollMs: 1,
    missionAckTimeoutMs: 30,
    missionAckPollMs: 1,
    ...extra,
  });
}

const delivered = {
  ok: true, composerCleared: true, conversationAdvanced: true,
  messageMatchesLastUserTurn: true, conversationBindingPreserved: true,
  domPresent: true, deliveryConfirmed: true, sendingStatus: false,
  sent: true, url: 'https://muse.ai/thread/teste', userMessageCount: 2,
  lastUserMessageId: 'u2', lastAssistantMessageId: null,
  baselineLastAssistantMessageId: null,
};

test('P0: mission relay accepted only with ack marker', async () => {
  const wc = fakePane([
    { ...delivered, ackPresent: false, accepted: false },
    { ...delivered, ackPresent: true, accepted: true, acceptanceEvidence: 'ack_marker' },
  ]);
  const bridge = bridgeWith(wc);
  const result = await bridge.sendMessage('pane-emily-629', 'revise', {
    requireAck: true, ackMarker: 'OK-629-EMILY-TESTE',
  });
  assert.equal(result.ok, true);
  assert.equal(result.domPresent, true);
  assert.equal(result.deliveryConfirmed, true);
  assert.equal(result.accepted, true);
  assert.equal(result.acceptanceEvidence, 'ack_marker');
});

test('P0: delivered without ack is pending, never success, never resent', async () => {
  const wc = fakePane([{ ...delivered, ackPresent: false, accepted: false }]);
  const bridge = bridgeWith(wc);
  const result = await bridge.sendMessage('pane-emily-629', 'revise', {
    requireAck: true, ackMarker: 'OK-629-EMILY-TESTE',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'mission_ack_not_received');
  assert.equal(result.deliveryConfirmed, true);
  assert.equal(result.accepted, false);
  assert.equal(result.retrySafe, false);
  assert.equal(result.recoveryRequired, true);
});

test('P0: stuck sending (Carlos case) never confirms delivery', async () => {
  const wc = fakePane([{
    ...delivered, sent: false, deliveryConfirmed: false,
    sendingStatus: true, accepted: false,
  }]);
  const bridge = bridgeWith(wc);
  const result = await bridge.sendMessage('pane-carlos', 'marcador');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'message_send_unconfirmed');
  assert.equal(result.domPresent, true);
  assert.equal(result.deliveryConfirmed, false);
  assert.equal(result.sendingStatus, true);
  assert.equal(result.diagnosis.stuckSending, true);
});

test('P0: legacy sofia/emily aliases do not resolve to core panes', () => {
  assert.equal(normalizePaneTarget('sofia'), 'sofia'); // id generico, nao workspace
  assert.notEqual(normalizePaneTarget('sofia'), 'workspace');
  assert.notEqual(normalizePaneTarget('emily'), 'chat');
  assert.equal(normalizePaneTarget('workspace'), 'workspace');
  assert.equal(normalizePaneTarget('chat'), 'chat');
});

test('P0: --from validated, envelope carries ack marker', () => {
  assert.equal(validateSender('Atlas').ok, true);
  assert.equal(validateSender('Emily').ok, true);
  assert.equal(validateSender('Leandro').ok, true);
  assert.equal(validateSender('Qualquer Um').ok, false);
  // #674: Max (OpenClaw, sem painel) e remetente externo registrado,
  // nunca destinatario com perfil/painel de missao.
  assert.deepEqual(validateSender('Max'), { ok: true, sender: 'Max', agentId: 'max' });
  assert.deepEqual(validateSender('max'), { ok: true, sender: 'Max', agentId: 'max' });
  assert.equal(profileForAgent('max'), null);
  assert.equal(parseArgs(['emily', 'oi', '--from', 'Max']).flags.from, 'Max');
  assert.throws(() => parseArgs(['emily', 'oi', '--mission', '629', '--from', 'Fulano']),
    /--from inválido/);
  const parsed = parseArgs(['emily', 'oi', '--mission', '629', '--from', 'atlas']);
  assert.equal(parsed.flags.from, 'Atlas');
  const envelope = buildMissionEnvelope({
    from: 'Atlas', missionId: '629', message: 'revise',
    ackMarker: 'OK-629-EMILY-ABC123',
  });
  assert.ok(envelope.includes('Ack obrigatório'));
  assert.ok(envelope.includes('OK-629-EMILY-ABC123'));
});
