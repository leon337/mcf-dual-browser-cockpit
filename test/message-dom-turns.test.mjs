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
    { role: 'user', text: 'oi', messageId: 'u1', turnKey: null },
    { role: 'assistant', text: 'olá', messageId: 'a1', turnKey: null },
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

test('observeTurns modern DOM resolves ancestor ids and strips UI chrome', async () => {
  const { observeTurns, observeUserTurns } = await import('../src/main/message-dom.mjs');
  const turnNode = {
    getAttribute: name => (name === 'data-turn-key' ? 'turn1' : null),
  };
  const unit = ({ key, text, ids = null, accepted = null }) => ({
    innerText: text,
    getAttribute: name => (name === 'data-content-search-unit-key' ? key : null),
    closest: selector => {
      if (selector === '[data-chatgpt-search-message-ids]') {
        return ids ? { getAttribute: () => ids } : null;
      }
      if (selector === '[data-accepted-prompt-id]') {
        return accepted ? { getAttribute: () => accepted } : null;
      }
      if (selector === '[data-turn-key]') return turnNode;
      return null;
    },
  });
  const doc = {
    querySelectorAll: selector => {
      if (selector === '[data-message-author-role]') return [];
      if (selector === '[data-content-search-unit-key]') {
        return [
          unit({ key: 'turn1:0:user', text: 'missão longa\nMostrar mais', accepted: 'u1' }),
          unit({ key: 'turn1:2:assistant', text: 'ChatGPT disse:\n\nresultado', ids: 'a1 a1' }),
        ];
      }
      if (selector === '[data-user-message-bubble]') {
        return [{ innerText: 'missão longa\nMostrar mais', getAttribute: () => null, closest: () => null }];
      }
      return [];
    },
  };
  const turns = observeTurns(doc);
  assert.equal(turns[0].messageId, 'u1');
  assert.equal(turns[0].text, 'missão longa');
  assert.equal(turns[0].turnKey, 'turn1');
  assert.equal(turns[1].messageId, 'a1');
  assert.equal(turns[1].text, 'resultado');
  const observed = observeUserTurns(doc, 'chat');
  assert.equal(observed.lastUserText, 'missão longa');
});

test('findClickControl ranks exact labels over earlier substring matches', async () => {
  const { findClickControl } = await import('../src/main/message-dom.mjs');
  const el = ({ text = '', aria = null, title = null, visible = true, disabled = false }) => ({
    innerText: text,
    value: '',
    disabled,
    getAttribute: name => (name === 'aria-label' ? aria : name === 'title' ? title : null),
    hasAttribute: name => name === 'disabled' && disabled,
    getBoundingClientRect: () => visible
      ? { width: 24, height: 24, top: 10, left: 10, bottom: 34, right: 34 }
      : { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 },
  });
  const docWith = elements => ({
    defaultView: {
      innerWidth: 1000,
      innerHeight: 800,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    },
    querySelectorAll: () => elements,
  });

  // "Mais" must hit the exact dock button, not an earlier "Mais opções".
  const maisOpcoes = el({ aria: 'Mais opções' });
  const mais = el({ aria: 'Mais' });
  const foundMais = findClickControl(docWith([maisOpcoes, mais]), 'Mais');
  assert.equal(foundMais.element, mais);
  assert.equal(foundMais.label, 'Mais');
  assert.equal(foundMais.match, 'exact');

  // "Nova conversa" must hit the new-chat button (short prefix label),
  // not a conversation title that merely starts with the same words.
  const title = el({ text: 'Nova conversa sobre o relatório de ontem à noite' });
  const newChat = el({ aria: 'Nova conversa paralela' });
  const foundNew = findClickControl(docWith([title, newChat]), 'Nova conversa');
  assert.equal(foundNew.element, newChat);
  assert.equal(foundNew.match, 'prefix');

  // "+" only matches an exact "+" label; it must not click a control
  // whose label merely contains a plus sign.
  assert.equal(findClickControl(docWith([el({ aria: 'Adicionar + anexo' })]), '+'), null);
  const plus = el({ aria: '+' });
  assert.equal(findClickControl(docWith([el({ aria: 'Adicionar + anexo' }), plus]), '+').element, plus);

  // Diacritics are ignored, and invisible/disabled controls are skipped.
  const settings = el({ aria: 'Configurações' });
  assert.equal(findClickControl(docWith([settings]), 'configuracoes').element, settings);
  assert.equal(findClickControl(docWith([el({ aria: 'Tarefas', visible: false })]), 'Tarefas'), null);
  assert.equal(findClickControl(docWith([el({ aria: 'Tarefas', disabled: true })]), 'Tarefas'), null);
});
