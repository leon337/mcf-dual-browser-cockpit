import test from 'node:test';
import assert from 'node:assert/strict';
import {
  observeUserTurns, verifyUserTurnDelivery, findSendControl,
  sampleGenerationDOM, GenerationStallTracker,
} from '../src/main/message-dom.mjs';
import { isGenerationStopControl } from '../src/main/generation-control.mjs';
import { LocalAgentBridge } from '../src/main/bridge.mjs';

const GEMINI = 'https://gemini.google.com/app/190002bbfe6a0dda';
const prompt = 'MCF teste de recuperação do Gemini';
const makeNode = text => ({
  innerText: text,
  getAttribute: () => null,
  closest: () => null,
  querySelector: selector => selector === '.query-content' ? { innerText: text } : null,
});

test('Gemini Angular turn bubbles ignore empty placeholders and recover the full latest prompt', () => {
  const document = {
    querySelectorAll: selector => selector === 'user-query-content'
      ? [makeNode(''), makeNode('Você disse MCF teste...\n\nMCF teste anterior'),
        makeNode(''), makeNode('Você disse MCF teste...\n\n' + prompt), makeNode('')]
      : [],
  };
  const turn = observeUserTurns(document, 'workspace');
  assert.equal(turn.userMessageCount, 2);
  assert.equal(turn.lastUserText, prompt);
  assert.ok(turn.lastUserSignature);
  const before = { url: GEMINI, userMessageCount: 1,
    lastUserSignature: '8:abcdef', lastUserMessageId: null };
  const verified = verifyUserTurnDelivery({
    pane: 'workspace', baseline: before, observation: turn, expectedMessage: prompt,
    composerCleared: true, url: GEMINI,
  });
  assert.equal(verified.sent, true);
  assert.equal(verified.conversationAdvanced, true);
});

test('Gemini delivery rejects reused bubble, unrelated message, changed conversation, or nonempty composer', () => {
  const prior = { url: GEMINI, userMessageCount: 2, lastUserSignature: 'abc' };
  const observation = { userMessageCount: 2, lastUserSignature: 'abc', lastUserText: prompt };
  for (const options of [
    { observation },
    { observation: { ...observation, lastUserSignature: 'def', lastUserText: 'outro pedido' } },
    { observation: { ...observation, userMessageCount: 3 },
      url: 'https://gemini.google.com/app/other' },
    { observation: { ...observation, userMessageCount: 3 }, composerCleared: false },
  ]) {
    const result = verifyUserTurnDelivery({ pane: 'workspace',
      baseline: prior, observation, expectedMessage: prompt,
      composerCleared: true, url: GEMINI, ...options });
    assert.equal(result.sent, false);
  }
});

test('reconciliation finds expected bubble superseded by a later user turn (#639)', () => {
  // Live case: Atlas message landed, then a permission click created a
  // newer user turn ("Sempre permitir"); latest-only matching locked
  // the pane in pending forever with domPresent=false.
  const before = { url: GEMINI, userMessageCount: 1,
    lastUserSignature: '8:abcdef', lastUserMessageId: null };
  const observation = { userMessageCount: 3, lastUserSignature: '9:123456',
    lastUserText: 'Sempre permitir',
    userTexts: ['pedido anterior', prompt, 'Sempre permitir'] };
  const verified = verifyUserTurnDelivery({
    pane: 'workspace', baseline: before, observation, expectedMessage: prompt,
    composerCleared: true, url: GEMINI,
  });
  assert.equal(verified.domPresent, true);
  assert.equal(verified.deliveryConfirmed, true);
  assert.equal(verified.sent, true);
  // The same text only in a pre-baseline turn must not confirm.
  const stale = verifyUserTurnDelivery({
    pane: 'workspace', baseline: before, expectedMessage: prompt,
    composerCleared: true, url: GEMINI,
    observation: { userMessageCount: 2, lastUserSignature: '9:123456',
      lastUserText: 'Sempre permitir',
      userTexts: [prompt, 'Sempre permitir'] },
  });
  assert.equal(stale.sent, false);
});

test('Gemini Parar resposta is correctly detected, never mistaken for send control', () => {
  assert.equal(isGenerationStopControl({ ariaLabel: 'Parar resposta' }), true);
  assert.equal(isGenerationStopControl({ ariaLabel: 'Parar de responder' }), true);
  assert.equal(isGenerationStopControl({ ariaLabel: 'Enviar mensagem' }), false);
});

test('stale generation requires unchanged fingerprint for full threshold', () => {
  let now = 0;
  const tracker = new GenerationStallTracker({ thresholdMs: 2000, clock: () => now });
  const sample = { url: GEMINI, generationActive: true,
    thinkingVisible: true, fingerprint: 'fingerprint-1' };
  assert.equal(tracker.observe('workspace', sample).suspectedStall, false);
  now = 1900;
  assert.equal(tracker.observe('workspace', sample).suspectedStall, false);
  now = 2100;
  assert.equal(tracker.observe('workspace', sample).suspectedStall, true);
  now = 2500;
  assert.equal(tracker.observe('workspace', { ...sample, fingerprint: 'new-output' }).suspectedStall, false);
  now = 4700;
  assert.equal(tracker.observe('workspace', { ...sample, fingerprint: 'new-output' }).suspectedStall, true);
  assert.equal(tracker.observe('workspace', { ...sample, generationActive: false }).suspectedStall, false);
});

test('GenerationStallTracker supports dynamic pane IDs and rejects invalid IDs', () => {
  let now = 0;
  const tracker = new GenerationStallTracker({ thresholdMs: 1000, clock: () => now });
  const sample = { url: GEMINI, generationActive: true, thinkingVisible: true, fingerprint: 'fp-dyn' };
  const first = tracker.observe('pane-abc12345', sample);
  assert.equal(first.ok, true);
  assert.equal(first.suspectedStall, false);
  now = 1500;
  assert.equal(tracker.observe('pane-abc12345', sample).suspectedStall, true);
  assert.equal(tracker.observe('../invalid', sample).ok, false);
});

test('stop recovery is never automatic; it needs user confirmation and matching fingerprint', async () => {
  let now = 0;
  let active = true;
  let clicks = 0;
  let modal = 0;
  const wc = {
    isDestroyed: () => false,
    getURL: () => GEMINI,
    executeJavaScript: async script => {
      if (script.includes('const fingerprint =')) {
        clicks += 1; active = false;
        return { ok: true, clicked: true, url: GEMINI };
      }
      if (script.includes('Cancelar geração de respostas?')) {
        modal += 1;
        return { modal: true, confirmed: true };
      }
      return { url: GEMINI, generationActive: active,
        fingerprint: 'fixed-sample', thinkingVisible: active };
    },
  };
  const bridge = new LocalAgentBridge({ wakeBeforeSend: false,
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: pane => pane === 'workspace' ? wc : null,
    captureDir: '/tmp', instanceId: 'test',
  });
  bridge.generationStalls = new GenerationStallTracker({ thresholdMs: 1000, clock: () => now });
  assert.equal((await bridge.getGenerationStatus('workspace')).suspectedStall, false);
  now = 1200;
  const status = await bridge.getGenerationStatus('workspace');
  assert.equal(status.suspectedStall, true);
  assert.equal((await bridge.recoverGeneration('workspace')).ok, false);
  assert.equal((await bridge.recoverGeneration('workspace',
    { confirm: true, fingerprint: 'wrong' })).ok, false);
  assert.equal(clicks, 0);
  const result = await bridge.recoverGeneration('workspace', {
    confirm: true, fingerprint: status.fingerprint,
  });
  assert.equal(result.ok, true);
  assert.equal(clicks, 1);
  assert.equal(modal, 1);
  assert.equal((await bridge.getGenerationStatus('workspace')).generationActive, false);
});

test('read-only sample protects source content; output contains hash, not model text', () => {
  const originalGetComputedStyle = globalThis.getComputedStyle;
  const originalLocation = globalThis.location;
  try {
    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
    globalThis.location = { href: GEMINI };
    const button = {
      getBoundingClientRect: () => ({ width: 50, height: 30 }),
      getAttribute: key => key === 'aria-label' ? 'Parar resposta' : null,
    };
    const response = {
      getBoundingClientRect: () => ({ width: 50, height: 50 }),
      innerText: 'RESPOSTA_PRIVADA_DE_TESTE',
    };
    const sample = sampleGenerationDOM({
      querySelectorAll: query => query === 'button' ? [button]
        : query.includes('model-response') ? [response] : [],
      body: { innerText: 'Raciocínio concluído\nPensando...' },
    });
    assert.equal(sample.generationActive, true);
    assert.equal(sample.thinkingVisible, true);
    assert.equal(JSON.stringify(sample).includes('RESPOSTA_PRIVADA_DE_TESTE'), false);
  } finally {
    globalThis.getComputedStyle = originalGetComputedStyle;
    globalThis.location = originalLocation;
  }
});


test('Muse web user bubbles are observed and verify delivery', () => {
  const document = {
    querySelectorAll: selector => selector === '.bg-chat-user-bubble'
      ? [makeNode('mensagem anterior'), makeNode(prompt)]
      : [],
  };
  const turn = observeUserTurns(document, 'chat');
  assert.equal(turn.userMessageCount, 2);
  assert.equal(turn.lastUserText, prompt);
  const verified = verifyUserTurnDelivery({
    pane: 'chat',
    // Virtualized list: rendered count stays 2, only the signature changes.
    baseline: { url: 'https://muse.ai/thread/abc', userMessageCount: 2,
      lastUserSignature: '8:abcdef', lastUserMessageId: null },
    observation: turn, expectedMessage: prompt,
    composerCleared: true, url: 'https://muse.ai/thread/abc',
  });
  assert.equal(verified.sent, true);
  // Navigating to a different thread (e.g. a sidebar click) must not verify.
  const wrongThread = verifyUserTurnDelivery({
    pane: 'chat',
    baseline: { url: 'https://muse.ai/thread/abc', userMessageCount: 1,
      lastUserSignature: '8:abcdef', lastUserMessageId: null },
    observation: turn, expectedMessage: prompt,
    composerCleared: true, url: 'https://muse.ai/thread/other',
  });
  assert.equal(wrongThread.sent, false);
  // A brand-new Muse thread (/thread/new -> /thread/<id>) still verifies.
  const newThread = verifyUserTurnDelivery({
    pane: 'chat',
    baseline: { url: 'https://muse.ai/thread/new', userMessageCount: 0,
      lastUserSignature: null, lastUserMessageId: null },
    observation: { userMessageCount: 1, lastUserText: prompt,
      lastUserSignature: '9:1234', lastUserMessageId: null },
    expectedMessage: prompt, composerCleared: true,
    url: 'https://muse.ai/thread/created',
  });
  assert.equal(newThread.sent, true);
});

test('findSendControl ignores off-viewport chat-list titles containing Enviar', () => {
  // Regression: the Muse sidebar lists a conversation titled
  // "Enviar mensagem de teste após reinício" before the composer in the
  // DOM; the old includes('enviar') search clicked it and navigated away
  // instead of sending.
  const button = ({ aria = null, text = '', rect }) => ({
    innerText: text, title: '', disabled: false,
    getAttribute: name => (name === 'aria-label' ? aria : null),
    hasAttribute: () => false,
    getBoundingClientRect: () => rect,
  });
  const sidebar = button({
    text: 'Enviar mensagem de teste após reinício\nReação aplicada\n16:55',
    rect: { left: 1185, top: 3221, right: 1528, bottom: 3295, width: 343, height: 74 },
  });
  const send = button({
    aria: 'Enviar',
    rect: { left: 1108, top: 577, right: 1127, bottom: 596, width: 19, height: 19 },
  });
  const composer = {
    getBoundingClientRect: () => ({ left: 413, top: 574, right: 1035, bottom: 598, width: 622, height: 24 }),
  };
  const document = {
    defaultView: {
      innerWidth: 1536, innerHeight: 631,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    },
    querySelector: selector => (selector === 'textarea' ? composer : null),
    querySelectorAll: selector => (selector === 'button' ? [sidebar, send] : []),
  };
  assert.equal(findSendControl(document), send);
});

test('HTTP recovery endpoints require instance auth and explicit confirmation', async () => {
  const wc = {
    isDestroyed: () => false, getURL: () => GEMINI, getTitle: () => 'Gemini',
    isLoading: () => false,
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    executeJavaScript: async () => ({
      url: GEMINI, generationActive: true,
      fingerprint: 'current', thinkingVisible: true,
    }),
  };
  const bridge = new LocalAgentBridge({ wakeBeforeSend: false,
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: pane => pane === 'workspace' ? wc : null,
    captureDir: '/tmp', instanceId: 'qa',
  });
  await bridge.start(0);
  const url = 'http://127.0.0.1:' + bridge.port;
  const headers = { Authorization: 'Bearer ' + bridge.token, 'X-MCF-Instance': 'qa' };
  const get = (route, h = headers) => fetch(url + route, { headers: h });
  const post = (route, data) => fetch(url + route, {
    method: 'POST', headers,
    body: JSON.stringify(data),
  });
  try {
    assert.equal((await get('/v1/generation-status?pane=workspace', {})).status, 401);
    const status = await (await get('/v1/generation-status?pane=workspace')).json();
    assert.equal(status.ok, true);
    assert.equal(status.suspectedStall, false);
    assert.equal((await post('/v1/generation/recover', { pane: 'workspace',
      confirm: false, fingerprint: 'current' })).status, 403);
    assert.equal((await post('/v1/generation/recover', { pane: 'workspace',
      confirm: true, fingerprint: 'incorrect' })).status, 409);
    assert.equal((await get('/v1/message-recovery?pane=workspace')).status, 200);
    assert.equal((await post('/v1/message-recovery/acknowledge',
      { pane: 'workspace' })).status, 409);
    assert.equal((await post('/v1/message-recovery/acknowledge',
      { pane: 'workspace', confirm: true })).status, 200);
    bridge.setPaused(true);
    assert.equal((await post('/v1/generation/recover',
      { pane: 'workspace', confirm: true, fingerprint: 'current' })).status, 423);
    assert.equal((await get('/v1/generation-status?pane=workspace')).status, 200);
  } finally {
    await bridge.stop();
  }
});

test('delivery verification: short message quoted in another bubble does not confirm', () => {
  const url = 'https://muse.ai/thread/abc';
  const baseline = { url, userMessageCount: 1, lastUserSignature: 'a' };
  const verify = (expectedMessage, lastUserText) => verifyUserTurnDelivery({
    pane: 'pane-x', baseline,
    observation: { userMessageCount: 2, lastUserSignature: 'b', lastUserText },
    expectedMessage, composerCleared: true, url,
  });
  // Quoted short text inside a different turn: not delivery.
  assert.equal(verify('yes',
    'The previous message said yes, but that is not what I asked.').sent, false);
  // Exact short bubble confirms only without sending status (P0 #629).
  assert.equal(verify('RECEBIDO', 'RECEBIDO').sent, true);
  const sending = verify('RECEBIDO', 'RECEBIDO Ainda enviando');
  assert.equal(sending.domPresent, true);
  assert.equal(sending.deliveryConfirmed, false);
  assert.equal(sending.sendingStatus, true);
  assert.equal(sending.sent, false);
  // Long message: rendered middle may differ, head/tail anchored.
  const long = 'Objetivo: ' + 'x'.repeat(80) + ' fim da mensagem longa.';
  const rendered = long.slice(0, 60) + ' [markdown] ' + long.slice(-60);
  assert.equal(verify(long, rendered).sent, true);
  assert.equal(verify(long, 'citando: ' + rendered).sent, false);
});

test('P0 #629: bubble status suffix is domPresent, never deliveryConfirmed', () => {
  const url = 'https://muse.ai/thread/abc';
  const baseline = { url, userMessageCount: 1, lastUserSignature: 'a' };
  const verify = (expectedMessage, lastUserText) => verifyUserTurnDelivery({
    pane: 'pane-x', baseline,
    observation: { userMessageCount: 2, lastUserSignature: 'b', lastUserText },
    expectedMessage, composerCleared: true, url,
  });
  const long = '[Atlas \u00b7 MCF Multichat] Objetivo: prova da matriz #614. '
    + 'Instrucoes Afirmativas: responda somente OK-614-CARLOS. '
    + 'Instrucoes Negativas: nenhuma outra acao; nao reenvie.';
  // Exact statuses observed live in the Carlos pane (#614 matrix).
  for (const suffix of [' Ainda enviando', ' Entrega não confirmada Mensagem']) {
    const r = verify(long, long + suffix);
    assert.equal(r.domPresent, true);
    assert.equal(r.deliveryConfirmed, false);
    assert.equal(r.sent, false);
  }
  assert.equal(verify('RECEBIDO', 'RECEBIDO Entrega não confirmada Mensagem').sent, false);
  // A different turn merely ending with a status does not confirm.
  assert.equal(verify(long, 'outra mensagem qualquer Entrega não confirmada Mensagem').sent, false);
  // Message that itself ends with the status words still confirms exact.
  assert.equal(verify('status: ainda enviando', 'status: ainda enviando').sent, true);
  // Speaker-label prefix in the bubble innerText (Carlos live, rodada 2).
  assert.equal(verify(long, 'Você: ' + long).sent, true);
  const labelled = verify(long, 'Você: ' + long + ' Ainda enviando');
  assert.equal(labelled.domPresent, true);
  assert.equal(labelled.deliveryConfirmed, false);
});

function fakeSendWc(state) {
  return {
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => 'https://muse.ai/thread/abc',
    getTitle: () => 'Muse',
    insertText: async () => { state.inserts += 1; },
    executeJavaScript: async script => {
      if (script.includes('visibilityState')) {
        return { readyState: 'complete',
          visibility: state.visible ? 'visible' : 'hidden' };
      }
      if (script.includes('MCF_MESSAGE_COMPOSER_READINESS')) {
        return { ok: true, composerPresent: true, domPresent: true, deliveryConfirmed: true, sendingStatus: false, composerEditable: true,
          generationActive: false, stopControl: null };
      }
      if (script.includes('const enforceChatMode')) {
        return { ok: true, baseline: { url: 'https://muse.ai/thread/abc',
          userMessageCount: 1, lastUserMessageId: null,
          lastUserSignature: 'a', lastAssistantMessageId: null } };
      }
      if (script.includes('MCF_MESSAGE_INSERT_VERIFICATION')) {
        return { ok: true, composerPresent: true, domPresent: true, deliveryConfirmed: true, sendingStatus: false, actualLength: 10, expectedLength: 10 };
      }
      if (script.includes('chat_send_control_not_found')) {
        state.submits += 1;
        return { ok: true, method: 'button' };
      }
      if (script.includes('automationResidual')) {
        return { ok: true, composerEmpty: true, composerTextLength: 0,
          automationResidual: false };
      }
      if (script.includes('conversationAdvanced')) {
        return { ok: true, composerCleared: true, conversationAdvanced: true,
          messageMatchesLastUserTurn: true, conversationBindingPreserved: true,
          sent: true, domPresent: true, deliveryConfirmed: true, sendingStatus: false, url: 'https://muse.ai/thread/abc',
          userMessageCount: 2, lastUserMessageId: null,
          lastAssistantMessageId: null, baselineLastAssistantMessageId: null };
      }
      return { ok: true };
    },
  };
}

test('#614 bug 1: suspended pane is resumed in background before wc lookup and sends', async () => {
  const state = { visible: false, inserts: 0, submits: 0, live: false,
    prepared: 0, restored: 0, focusCalls: 0 };
  const wc = fakeSendWc(state);
  const bridge = new LocalAgentBridge({ wakeBeforeSend: false,
    getWorkspaceWebContents: () => null,
    // Suspended: no webContents until background prepare resumes it.
    getPaneWebContents: () => state.live ? wc : null,
    listPanes: () => [{ id: 'pane-carlos', profileId: 'carlos-mcf', suspended: true }],
    focusPane: async () => { state.focusCalls += 1; },
    prepareBackgroundPane: async ({ pane, background }) => {
      assert.equal(pane, 'pane-carlos');
      assert.equal(background, true);
      state.prepared += 1; state.live = true; state.visible = true;
      return { ok: true, wasSuspended: true, wasHidden: true,
        restore: () => { state.restored += 1; } };
    },
    captureDir: '/tmp', instanceId: 'test-614-suspended',
    messageComposerReadyTimeoutMs: 1000, messageComposerReadyPollMs: 1,
  });
  const result = await bridge.sendMessage('pane-carlos', 'prova suspenso #614');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.deliveryConfirmed, true);
  assert.equal(result.backgroundPrepared.wasSuspended, true);
  assert.equal(state.prepared, 1);
  assert.equal(state.restored, 1);
  assert.equal(state.focusCalls, 0, 'background send never steals GUI focus/stage');
  assert.equal(state.submits, 1);
});

test('#614 bug 2: hidden off-stage pane gets real bounds in background and sends', async () => {
  const state = { visible: false, inserts: 0, submits: 0, live: true,
    prepared: 0, restored: 0, focusCalls: 0 };
  const wc = fakeSendWc(state);
  const bridge = new LocalAgentBridge({ wakeBeforeSend: false,
    getWorkspaceWebContents: () => null,
    getPaneWebContents: () => wc,
    listPanes: () => [{ id: 'pane-sofia', profileId: 'muse-leonardo-paulo', suspended: false }],
    focusPane: async () => { state.focusCalls += 1; },
    prepareBackgroundPane: async () => {
      // Bounds reais atras do palco: visibility segue hidden por oclusao
      // e mesmo assim o envio prossegue (composer pronto decide).
      state.prepared += 1;
      return { ok: true, wasSuspended: false, wasHidden: true,
        restore: () => { state.restored += 1; } };
    },
    captureDir: '/tmp', instanceId: 'test-614-hidden',
    messageComposerReadyTimeoutMs: 1000, messageComposerReadyPollMs: 1,
  });
  const result = await bridge.sendMessage('pane-sofia', 'prova oculto #614');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.deliveryConfirmed, true);
  assert.equal(result.backgroundPrepared.wasHidden, true);
  assert.equal(state.restored, 1, 'stage bounds restored after send');
  assert.equal(state.focusCalls, 0);
  assert.equal(state.submits, 1);
});
