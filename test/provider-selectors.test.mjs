import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_SELECTORS,
  CHATGPT_SELECTORS,
  GEMINI_SELECTORS,
  MUSE_SELECTORS,
  STOP_CONTROL_LABELS,
  SEND_EXACT_LABELS,
  detectComposerBlockReason,
} from '../src/main/provider-selectors/index.mjs';
import { observeUserTurns } from '../src/main/message-dom.mjs';

test('provider selector registries expose versioned contracts for chatgpt, gemini and muse', () => {
  assert.equal(PROVIDER_SELECTORS.chatgpt, CHATGPT_SELECTORS);
  assert.equal(PROVIDER_SELECTORS.gemini, GEMINI_SELECTORS);
  assert.equal(PROVIDER_SELECTORS.muse, MUSE_SELECTORS);
  for (const spec of Object.values(PROVIDER_SELECTORS)) {
    assert.ok(typeof spec.version === 'string' && spec.version.length > 0);
    assert.ok(Array.isArray(spec.composer) && spec.composer.length > 0);
  }
  assert.ok(STOP_CONTROL_LABELS.includes('parar resposta'));
  assert.ok(SEND_EXACT_LABELS.includes('enviar'));
});

test('detectComposerBlockReason extracts React fiber disableReason and fails closed without React', () => {
  assert.equal(detectComposerBlockReason(null), null);
  assert.equal(detectComposerBlockReason({ parentElement: null }), null);

  const fiberParent = {
    memoizedProps: { disableReason: 'rate_limit_hard_block' },
    return: null,
  };
  const node = {
    '__reactFiber$abc123': { memoizedProps: {}, return: fiberParent },
    parentElement: null,
  };
  assert.equal(detectComposerBlockReason(node), 'rate_limit_hard_block');
});

test('contract smoke: provider turn selectors match observeUserTurns fixtures', () => {
  const mkBubble = text => ({ innerText: text, getAttribute: () => null, closest: () => null });
  const chatDoc = {
    querySelectorAll: sel => sel === CHATGPT_SELECTORS.userTurnModern ? [mkBubble('ola chatgpt')] : [],
  };
  assert.equal(observeUserTurns(chatDoc, 'chat').lastUserText, 'ola chatgpt');

  const geminiDoc = {
    querySelectorAll: sel => sel === GEMINI_SELECTORS.userTurn
      ? [{ innerText: 'Você disse ola\n\nola gemini', querySelector: () => null, getAttribute: () => null, closest: () => null }]
      : [],
  };
  assert.equal(observeUserTurns(geminiDoc, 'workspace').lastUserText, 'ola gemini');

  const museDoc = {
    querySelectorAll: sel => sel === MUSE_SELECTORS.userTurn ? [mkBubble('ola muse')] : [],
  };
  assert.equal(observeUserTurns(museDoc, 'chat').lastUserText, 'ola muse');
});
