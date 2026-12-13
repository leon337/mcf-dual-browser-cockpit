import test from 'node:test';
import assert from 'node:assert/strict';
import { observeTurns } from '../src/main/message-dom.mjs';

function node({ attrs = {}, text = '' }) {
  return {
    innerText: text,
    getAttribute: name => attrs[name] ?? null,
  };
}

function fakeDocument({ legacy = [], units = [] }) {
  return {
    querySelectorAll: selector => {
      if (selector === '[data-message-author-role]') return legacy;
      if (selector === '[data-content-search-unit-key]') return units;
      return [];
    },
  };
}

test('observeTurns reads legacy author-role DOM', () => {
  const doc = fakeDocument({
    legacy: [
      node({ attrs: { 'data-message-author-role': 'user', 'data-message-id': 'u1' }, text: 'oi' }),
      node({ attrs: { 'data-message-author-role': 'assistant', 'data-message-id': 'a1' }, text: 'olá' }),
    ],
  });
  assert.deepEqual(observeTurns(doc), [
    { role: 'user', text: 'oi', messageId: 'u1' },
    { role: 'assistant', text: 'olá', messageId: 'a1' },
  ]);
});

test('observeTurns reads 2026 modern unit DOM without author roles', () => {
  const doc = fakeDocument({
    units: [
      node({
        attrs: {
          'data-content-search-unit-key': 'turn1:0:user',
          'data-chatgpt-search-message-ids': 'u1',
        },
        text: '[MCF PANE AGENT IDENTITY] agent_id: Sofia',
      }),
      node({
        attrs: {
          'data-content-search-unit-key': 'turn1:2:assistant',
          'data-chatgpt-search-message-ids': 'a1 a1',
        },
        text: 'MCF_AGENT_READY agent_id=Sofia session_id=x',
      }),
      // Duplicate unit key must not double-count the turn.
      node({
        attrs: { 'data-content-search-unit-key': 'turn1:2:assistant' },
        text: 'MCF_AGENT_READY agent_id=Sofia session_id=x',
      }),
      node({
        attrs: { 'data-content-search-unit-key': 'turn1:1:tool' },
        text: 'ignored',
      }),
    ],
  });
  const turns = observeTurns(doc);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].role, 'user');
  assert.equal(turns[0].messageId, 'u1');
  assert.equal(turns[1].role, 'assistant');
  assert.equal(turns[1].messageId, 'a1');
  assert.match(turns[1].text, /MCF_AGENT_READY/);
});
