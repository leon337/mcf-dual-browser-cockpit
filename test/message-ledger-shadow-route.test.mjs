import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalAgentBridge } from '../src/main/bridge.mjs';
import { LedgerShadowObserver } from '../src/main/message-ledger-shadow.mjs';

// Regressao do bypass 2026-12-20: o hook shadow no sendMessage publico
// nao via a rota oficial POST /v1/message (chama #sendMessage direto).
// Este teste prova a observacao pela rota real, nao pelo metodo.

const delivered = {
  ok: true, composerCleared: true, conversationAdvanced: true,
  messageMatchesLastUserTurn: true, conversationBindingPreserved: true,
  domPresent: true, deliveryConfirmed: true, sendingStatus: false,
  sent: true, url: 'https://muse.ai/thread/teste', userMessageCount: 2,
  lastUserMessageId: 'u2', lastAssistantMessageId: null,
  baselineLastAssistantMessageId: null,
};

function fakePane() {
  return {
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => 'https://muse.ai/thread/teste',
    getTitle: () => 'Atlas',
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
      if (script.includes('conversationAdvanced')) {
        return { ...delivered, ackPresent: false, accepted: false };
      }
      if (script.includes('const expected =')) return { ok: true, composerEmpty: true };
      if (script.includes('MCF_DRAFT_CLEANUP')) return { ok: true, cleaned: true, remainingLength: 0 };
      return { ok: true };
    },
  };
}

test('rota oficial POST /v1/message e observada pelo shadow', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcf-shadow-route-'));
  const flagFile = path.join(dir, 'shadow.enabled');
  writeFileSync(flagFile, '1');
  const shadow = new LedgerShadowObserver({
    flagFile, dbPath: path.join(dir, 'shadow.sqlite3'),
  });
  const wc = fakePane();
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: () => wc,
    listPanes: () => [{ id: 'pane-a3662b9a4a' }],
    captureDir: dir,
    instanceId: 'test-shadow-route',
    wakeBeforeSend: false,
    messageVerifyAttempts: 3,
    messageVerifyPollMs: 1,
    ledgerShadow: shadow,
  });
  await bridge.start(0);
  t.after(async () => { await bridge.stop(); rmSync(dir, { recursive: true, force: true }); });
  const call = async (method, route, body) => {
    const r = await fetch(`http://127.0.0.1:${bridge.port}${route}`, {
      method,
      headers: { Authorization: `Bearer ${bridge.token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };

  const envelope = '[MCF v2] id=msg-shadow-rota-01 tipo=request nivel=T1 '
    + 'de=emily para=atlas conversa=mcf-comunicacao-20261220 sender=emily\n'
    + 'corpo-secreto-nao-persistir';
  const sent = await call('POST', '/v1/message', {
    pane: 'pane-a3662b9a4a', message: envelope,
  });
  assert.equal(sent.data.ok, true);

  const status = await call('GET', '/v1/ledger-shadow/status');
  assert.equal(status.data.enabled, true);
  assert.equal(status.data.metrics.observedSends, 1);
  assert.equal(status.data.messages.length, 1);
  assert.equal(status.data.messages[0].id, 'msg-shadow-rota-01');
  assert.equal(status.data.messages[0].state, 'delivered_unacked');
  assert.equal(status.data.chain.ok, true);
  assert.ok(!shadow.exportJsonl().includes('corpo-secreto-nao-persistir'),
    'payload nao pode ser persistido/exportado');
});
