import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { LocalAgentBridge } from '../src/main/bridge.mjs';
import {
  WAKE_DEFAULTS,
  classifyWakeProbe,
  wakeBeforeSend,
} from '../src/main/wake-before-send.mjs';
import {
  buildWakeBeforeSendProbe,
  buildWakeDomClickProbe,
} from '../src/main/dom-probes/composer.mjs';

// Relogio falso: sleep avanca o tempo, sem esperar de verdade.
function fakeClock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    sleep: async ms => { current += ms; },
    advance: ms => { current += ms; },
    get current() { return current; },
  };
}

const awakeProbe = (overrides = {}) => ({
  ok: true,
  composerPresent: true,
  composerEditable: true,
  composerFocused: true,
  priorSending: false,
  generationActive: false,
  visibility: 'hidden',
  mutations: 0,
  msSinceLastMutation: 0,
  composerRect: { x: 10, y: 500, width: 600, height: 60, centerX: 310, centerY: 530 },
  viewport: { width: 900, height: 700 },
  ...overrides,
});

test('wake defaults cap the wait at about three seconds', () => {
  assert.equal(WAKE_DEFAULTS.timeoutMs, 3000);
  assert.ok(WAKE_DEFAULTS.coldFullDwellMs <= WAKE_DEFAULTS.timeoutMs);
  assert.equal(classifyWakeProbe(null).known, false);
  assert.equal(classifyWakeProbe({ ok: true }).known, false);
  assert.equal(classifyWakeProbe(awakeProbe()).hardReady, true);
});

test('cold pane: click wakes, mutation burst settles, ready before the cap', async () => {
  const clock = fakeClock();
  let clickedAt = null;
  let clicks = 0;
  const result = await wakeBeforeSend({
    now: clock.now,
    sleep: clock.sleep,
    lastActivityAt: null,
    click: async () => { clicks += 1; clickedAt = clock.current; return { method: 'sendInputEvent' }; },
    probe: async mode => {
      if (mode === 'cleanup') return { ok: true, cleaned: true };
      if (clickedAt === null) {
        return awakeProbe({ composerFocused: false, mutations: 0, msSinceLastMutation: 0 });
      }
      const elapsed = clock.current - clickedAt;
      // Atividade de acordar logo apos o clique, depois quietude.
      return awakeProbe({
        composerFocused: true,
        mutations: 12,
        msSinceLastMutation: Math.max(0, elapsed - 300),
      });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(clicks, 1);
  assert.equal(result.clickMethod, 'sendInputEvent');
  assert.equal(result.reason, 'cold_wake_activity_settled');
  assert.ok(result.waitedMs >= WAKE_DEFAULTS.coldMinDwellMs);
  assert.ok(result.waitedMs < WAKE_DEFAULTS.timeoutMs);
});

test('cold pane without wake activity waits the full dwell, still capped', async () => {
  const clock = fakeClock();
  let clicked = false;
  const result = await wakeBeforeSend({
    now: clock.now,
    sleep: clock.sleep,
    lastActivityAt: clock.current - 10 * 60 * 1000,
    click: async () => { clicked = true; return { method: 'sendInputEvent' }; },
    probe: async mode => {
      if (mode === 'cleanup') return { ok: true, cleaned: true };
      return awakeProbe({
        composerFocused: clicked,
        mutations: 0,
        msSinceLastMutation: 99999,
      });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'cold_wake_dwell_elapsed');
  assert.ok(result.waitedMs >= WAKE_DEFAULTS.coldFullDwellMs);
  assert.ok(result.waitedMs <= WAKE_DEFAULTS.timeoutMs);
});

test('P0 #629: warm pane with priorSending blocks, never sends over it', async () => {
  const clock = fakeClock();
  let clicks = 0;
  const result = await wakeBeforeSend({
    now: clock.now,
    sleep: clock.sleep,
    lastActivityAt: clock.current - 5000,
    click: async () => { clicks += 1; return { method: 'sendInputEvent' }; },
    probe: async mode => (mode === 'cleanup'
      ? { ok: true, cleaned: true }
      : awakeProbe({ priorSending: true })),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'prior_message_still_sending');
  assert.equal(result.retrySafe, true);
  assert.equal(result.resent, false);
  assert.equal(clicks, 1);
});

test('warm but unfocused pane: click and short refocus dwell only', async () => {
  const clock = fakeClock();
  let clicked = false;
  const result = await wakeBeforeSend({
    now: clock.now,
    sleep: clock.sleep,
    lastActivityAt: clock.current - 5000,
    click: async () => { clicked = true; return { method: 'sendInputEvent' }; },
    probe: async mode => {
      if (mode === 'cleanup') return { ok: true, cleaned: true };
      return awakeProbe({ composerFocused: clicked });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'warm_refocused');
  assert.ok(result.waitedMs >= WAKE_DEFAULTS.warmMinDwellMs);
  assert.ok(result.waitedMs < WAKE_DEFAULTS.coldMinDwellMs);
});

test('hard timeout aborts before filling: recoverable, retrySafe, no duplicate', async () => {
  const clock = fakeClock();
  let clicks = 0;
  const result = await wakeBeforeSend({
    now: clock.now,
    sleep: clock.sleep,
    lastActivityAt: null,
    click: async () => { clicks += 1; return { method: 'sendInputEvent' }; },
    probe: async mode => (mode === 'cleanup'
      ? { ok: true, cleaned: true }
      : awakeProbe({ composerEditable: false, composerFocused: false })),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'chat_wake_timeout');
  assert.equal(result.retrySafe, true);
  assert.equal(result.resent, false);
  assert.equal(result.timedOut, true);
  assert.equal(clicks, 1);
  assert.ok(result.waitedMs >= WAKE_DEFAULTS.timeoutMs);
  assert.ok(result.waitedMs <= WAKE_DEFAULTS.timeoutMs + WAKE_DEFAULTS.pollMs);
});

test('P0 #629: soft timeout on cold pane is retrySafe error, warm proceeds degraded', async () => {
  const clock = fakeClock();
  const result = await wakeBeforeSend({
    now: clock.now,
    sleep: clock.sleep,
    lastActivityAt: null,
    click: async () => ({ method: 'sendInputEvent' }),
    probe: async mode => (mode === 'cleanup'
      ? { ok: true, cleaned: true }
      // Editavel, mas foco nunca observavel em painel oculto.
      : awakeProbe({ composerFocused: false, mutations: 3, msSinceLastMutation: 99999 })),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'chat_wake_degraded');
  assert.equal(result.retrySafe, true);
  assert.equal(result.resent, false);
  assert.equal(result.reason, 'soft_readiness_timeout_cold_pane');

  const warmClock = fakeClock();
  const warm = await wakeBeforeSend({
    now: warmClock.now, sleep: warmClock.sleep,
    lastActivityAt: warmClock.current - 5000,
    click: async () => ({ method: 'sendInputEvent' }),
    probe: async mode => (mode === 'cleanup'
      ? { ok: true, cleaned: true }
      : awakeProbe({ composerFocused: false, mutations: 3, msSinceLastMutation: 99999 })),
  });
  assert.equal(warm.ok, true);
  assert.equal(warm.degraded, true);
  assert.equal(warm.reason, 'soft_readiness_timeout_proceed_once');
});

test('cold pane waits for a prior sending state to clear', async () => {
  const clock = fakeClock();
  let clickedAt = null;
  const result = await wakeBeforeSend({
    now: clock.now,
    sleep: clock.sleep,
    lastActivityAt: null,
    click: async () => { clickedAt = clock.current; return { method: 'sendInputEvent' }; },
    probe: async mode => {
      if (mode === 'cleanup') return { ok: true, cleaned: true };
      const elapsed = clickedAt === null ? 0 : clock.current - clickedAt;
      return awakeProbe({
        composerFocused: clickedAt !== null,
        priorSending: elapsed < 2000,
        mutations: 8,
        msSinceLastMutation: Math.max(0, elapsed - 200),
      });
    },
  });
  assert.equal(result.ok, true);
  assert.ok(result.waitedMs >= 2000);
  assert.ok(result.waitedMs <= WAKE_DEFAULTS.timeoutMs);
});

test('P0 #629: unknown probe shape or failure on cold pane is retrySafe error', async () => {
  const clock = fakeClock();
  let clicks = 0;
  const click = async () => { clicks += 1; return { method: 'sendInputEvent' }; };
  const unknown = await wakeBeforeSend({
    now: clock.now, sleep: clock.sleep, click,
    probe: async mode => (mode === 'cleanup' ? { ok: true } : { ok: true }),
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'chat_wake_degraded');
  assert.equal(unknown.retrySafe, true);
  assert.equal(unknown.waitedMs, 0);

  const failed = await wakeBeforeSend({
    now: clock.now, sleep: clock.sleep, click,
    probe: async mode => {
      if (mode === 'cleanup') return { ok: true };
      throw new Error('renderer gone');
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'chat_wake_degraded');
  assert.equal(failed.retrySafe, true);
  assert.equal(failed.reason, 'wake_probe_failed');
  assert.equal(clicks, 0);
});

test('wake probe builders emit valid JS with contract markers', () => {
  for (const mode of ['reset', 'poll', 'cleanup']) {
    const script = buildWakeBeforeSendProbe(mode);
    assert.ok(script.includes('MCF_WAKE_BEFORE_SEND'));
    assert.doesNotThrow(() => new Function(`return (${script})`));
  }
  assert.ok(buildWakeDomClickProbe().includes('MCF_WAKE_DOM_CLICK'));
  assert.doesNotThrow(() => new Function(`return (${buildWakeDomClickProbe()})`));
});

// --- Integracao com o caminho oficial de envio do bridge ---

function fakePane({ wakeState, verification, events, focusWorks = true }) {
  return {
    isDestroyed: () => false,
    getURL: () => 'https://muse.ai/thread/teste',
    getTitle: () => 'Carlos',
    isLoading: () => false,
    focus: () => {
      events.push('wc-focus');
      if (focusWorks) wakeState.documentHasFocus = true;
    },
    sendInputEvent: event => {
      events.push('input:' + event.type + ':' + event.x + ',' + event.y);
      if (event.type === 'mouseUp') {
        wakeState.composerFocused = true;
        wakeState.mutations = 6;
        wakeState.msSinceLastMutation = 1000;
      }
    },
    insertText: async () => { events.push('insert'); },
    executeJavaScript: async script => {
      if (script.includes('MCF_WAKE_BEFORE_SEND')) {
        if (script.includes('const mode = "cleanup"')) return { ok: true, cleaned: true };
        events.push('wake-probe');
        return { ...wakeState };
      }
      if (script.includes('MCF_MESSAGE_COMPOSER_READINESS')) {
        return { ok: true, composerPresent: true, composerEditable: true, generationActive: false };
      }
      if (script.includes('const enforceChatMode')) {
        events.push('prepare');
        return {
          ok: true,
          baseline: {
            url: 'https://muse.ai/thread/teste',
            userMessageCount: 1,
            lastUserMessageId: 'user-old',
            lastAssistantMessageId: 'assistant-old',
          },
        };
      }
      if (script.includes('MCF_MESSAGE_INSERT_VERIFICATION')) {
        return { ok: true, composerPresent: true, actualLength: 5, expectedLength: 5 };
      }
      if (script.includes('chat_send_control_not_found')) {
        events.push('send-click');
        return { ok: true, method: 'button' };
      }
      if (script.includes('conversationAdvanced')) return verification;
      if (script.includes('MCF_DRAFT_CLEANUP')) {
        return { ok: true, cleaned: true, remainingLength: 0 };
      }
      if (script.includes('const expected =')) {
        return { ok: true, composerEmpty: true, composerTextLength: 0, automationResidual: false };
      }
      return { ok: true };
    },
  };
}

const fastWake = {
  timeoutMs: 1000,
  pollMs: 1,
  warmMinDwellMs: 1,
  coldMinDwellMs: 10,
  coldFullDwellMs: 50,
  quietMs: 5,
};

test('bridge send wakes a cold pane with synthetic click before inserting', async () => {
  const events = [];
  const wakeState = awakeProbe({ composerFocused: false });
  const wc = fakePane({
    wakeState,
    events,
    verification: {
      ok: true, composerCleared: true, conversationAdvanced: true, sent: true,
      domPresent: true, deliveryConfirmed: true, accepted: true,
      acceptanceEvidence: 'generation_active',
      messageMatchesLastUserTurn: true, sendingStatus: false,
      url: 'https://muse.ai/thread/teste', userMessageCount: 2,
      lastUserMessageId: 'user-new', lastAssistantMessageId: 'assistant-old',
      baselineLastAssistantMessageId: 'assistant-old',
    },
  });
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: () => wc,
    captureDir: os.tmpdir(),
    instanceId: 'test',
    wakeBeforeSend: fastWake,
    messageVerifyPollMs: 1,
  });

  const first = await bridge.sendMessage('chat', 'ola carlos');
  assert.equal(first.ok, true);
  assert.equal(first.deliveryConfirmed, true);
  assert.equal(first.wake.clicked, true);
  assert.equal(first.wake.clickMethod, 'sendInputEvent');
  const clickIndex = events.findIndex(e => e.startsWith('input:mouseDown'));
  assert.ok(clickIndex >= 0);
  assert.ok(events[clickIndex].endsWith(':310,530'));
  assert.ok(clickIndex < events.indexOf('insert'));
  assert.ok(events.indexOf('insert') < events.indexOf('send-click'));

  // Segundo envio imediato: painel quente e focado, sem clique nem atraso.
  const inputsBefore = events.filter(e => e.startsWith('input:')).length;
  const second = await bridge.sendMessage('chat', 'de novo');
  assert.equal(second.ok, true);
  assert.equal(second.wake.skipped, true);
  assert.equal(second.wake.reason, 'already_awake_warm');
  assert.equal(events.filter(e => e.startsWith('input:')).length, inputsBefore);
});

test('bridge wake hard timeout never inserts text', async () => {
  const events = [];
  const wakeState = awakeProbe({ composerEditable: false, composerFocused: false });
  const wc = fakePane({ wakeState, events, verification: { ok: true } });
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: () => wc,
    captureDir: os.tmpdir(),
    instanceId: 'test',
    wakeBeforeSend: { ...fastWake, timeoutMs: 30 },
    messageVerifyPollMs: 1,
  });
  const result = await bridge.sendMessage('chat', 'nao deve digitar');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'chat_wake_timeout');
  assert.equal(result.retrySafe, true);
  assert.equal(result.resent, false);
  assert.equal(events.includes('insert'), false);
  assert.equal(events.includes('send-click'), false);
});

test('stuck sending is diagnosed and never resent blindly', async () => {
  const events = [];
  const wakeState = awakeProbe();
  const wc = fakePane({
    wakeState,
    events,
    verification: {
      ok: true, composerCleared: true, conversationAdvanced: true, sent: false,
      domPresent: true, deliveryConfirmed: false, accepted: false,
      messageMatchesLastUserTurn: true, sendingStatus: true,
      url: 'https://muse.ai/thread/teste', userMessageCount: 2,
      lastUserMessageId: 'user-new',
    },
  });
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: () => wc,
    captureDir: os.tmpdir(),
    instanceId: 'test',
    wakeBeforeSend: fastWake,
    messageVerifyAttempts: 3,
    messageVerifyPollMs: 1,
  });
  const stuck = await bridge.sendMessage('chat', 'presa enviando');
  assert.equal(stuck.ok, false);
  assert.equal(stuck.error, 'message_send_unconfirmed');
  assert.equal(stuck.retrySafe, false);
  assert.equal(stuck.diagnosis.stuckSending, true);
  assert.equal(stuck.diagnosis.messagePresentInPane, true);
  assert.equal(stuck.diagnosis.pendingReconciliation, true);

  const again = await bridge.sendMessage('chat', 'presa enviando');
  assert.equal(again.ok, false);
  assert.equal(again.error, 'message_delivery_reconciliation_required');
  assert.equal(events.filter(e => e === 'insert').length, 1);
  assert.equal(events.filter(e => e === 'send-click').length, 1);
});

test('#50: classifyWakeProbe marca inativo so com documentHasFocus=false explicito', () => {
  assert.equal(classifyWakeProbe(awakeProbe({ documentHasFocus: false })).inactive, true);
  assert.equal(classifyWakeProbe(awakeProbe({ documentHasFocus: true })).inactive, false);
  assert.equal(classifyWakeProbe(awakeProbe()).inactive, false);
  assert.equal(classifyWakeProbe(awakeProbe({ visibility: 'hidden' })).inactive, false);
});

test('#50: painel quente inativo nao pula o wake; clique que foca o documento acorda', async () => {
  const clock = fakeClock();
  let clicked = false;
  const result = await wakeBeforeSend({
    now: clock.now, sleep: clock.sleep,
    lastActivityAt: clock.current - 5000,
    click: async probeState => {
      clicked = true;
      assert.equal(probeState.documentHasFocus, false);
      return { method: 'sendInputEvent', documentFocusAttempted: true };
    },
    probe: async mode => {
      if (mode === 'cleanup') return { ok: true, cleaned: true };
      return awakeProbe({
        composerFocused: true,
        documentHasFocus: clicked,
      });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, false);
  assert.notEqual(result.reason, 'already_awake_warm');
  assert.equal(result.documentFocusAttempted, true);
  assert.equal(result.lastProbe.inactive, false);
});

test('#50: inativo persistente aborta retrySafe antes de preencher, mesmo quente', async () => {
  for (const lastActivityAt of [null, 1_000_000 - 5000]) {
    const clock = fakeClock();
    const result = await wakeBeforeSend({
      now: clock.now, sleep: clock.sleep, lastActivityAt,
      config: { timeoutMs: 300, pollMs: 50 },
      click: async () => ({ method: 'sendInputEvent', documentFocusAttempted: true }),
      probe: async mode => (mode === 'cleanup'
        ? { ok: true, cleaned: true }
        : awakeProbe({ composerFocused: true, documentHasFocus: false })),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'chat_wake_inactive');
    assert.equal(result.retrySafe, true);
    assert.equal(result.resent, false);
    assert.equal(result.lastProbe.inactive, true);
  }
});

test('#50: bridge chama wc.focus() antes do clique sintetico em painel inativo', async () => {
  const events = [];
  const wakeState = awakeProbe({ composerFocused: true, documentHasFocus: false });
  const wc = fakePane({
    wakeState, events,
    verification: {
      ok: true, composerCleared: true, conversationAdvanced: true, sent: true,
      domPresent: true, deliveryConfirmed: true, accepted: true,
      messageMatchesLastUserTurn: true, sendingStatus: false,
      url: 'https://muse.ai/thread/teste', userMessageCount: 2,
      lastUserMessageId: 'user-new', lastAssistantMessageId: 'assistant-old',
      baselineLastAssistantMessageId: 'assistant-old',
    },
  });
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: () => wc,
    captureDir: os.tmpdir(),
    instanceId: 'test',
    wakeBeforeSend: fastWake,
    messageVerifyPollMs: 1,
  });
  const result = await bridge.sendMessage('chat', 'acorda painel');
  assert.equal(result.ok, true);
  assert.equal(result.wake.documentFocusAttempted, true);
  assert.ok(events.indexOf('wc-focus') >= 0);
  assert.ok(events.indexOf('wc-focus') < events.findIndex(e => e.startsWith('input:mouseDown')));
  assert.ok(events.indexOf('wc-focus') < events.indexOf('insert'));
  // Segundo envio: ativo e quente, pula sem novo foco/clique.
  const second = await bridge.sendMessage('chat', 'de novo');
  assert.equal(second.ok, true);
  assert.equal(second.wake.reason, 'already_awake_warm');
  assert.equal(events.filter(e => e === 'wc-focus').length, 1);
});

test('#50: bridge nunca insere texto se o documento segue inativo', async () => {
  const events = [];
  const wakeState = awakeProbe({ composerFocused: true, documentHasFocus: false });
  const wc = fakePane({ wakeState, events, verification: { ok: true }, focusWorks: false });
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => wc,
    getPaneWebContents: () => wc,
    captureDir: os.tmpdir(),
    instanceId: 'test',
    wakeBeforeSend: { ...fastWake, timeoutMs: 60 },
    messageVerifyPollMs: 1,
  });
  const result = await bridge.sendMessage('chat', 'nao deve digitar inativo');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'chat_wake_inactive');
  assert.equal(result.retrySafe, true);
  assert.equal(result.resent, false);
  assert.equal(events.includes('wc-focus'), true);
  assert.equal(events.includes('insert'), false);
  assert.equal(events.includes('send-click'), false);
});
