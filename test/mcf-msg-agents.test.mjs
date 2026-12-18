import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENTS, profileForAgent } from '../tools/mcf-msg.mjs';

// Missão #614 (Envelope): nome do agente resolve o profileId canônico;
// desconhecido nunca vira Atlas.
test('mcf-msg resolve todos os agentes nomeados por perfil canônico', () => {
  assert.deepEqual(AGENTS, {
    atlas: 'vision-lab-web',
    sofia: 'muse-leonardo-paulo',
    emily: 'muse-emily',
    mestre: 'mestre-mcf',
    leo: 'leo-mcf',
    leonardo: 'leonardo-mcf',
    carlos: 'carlos-mcf',
    rafael: 'rafael-mcf',
    renato: 'renato-mcf',
    chatgpt: 'chat-main',
    gemini: 'gemini-main',
  });
  assert.equal(profileForAgent('rafael'), 'rafael-mcf');
  assert.equal(profileForAgent('Renato'), 'renato-mcf');
  assert.equal(profileForAgent('atlas'), 'vision-lab-web');
});

test('mcf-msg perfil desconhecido não é Atlas', () => {
  assert.equal(profileForAgent('desconhecido'), null);
  assert.equal(profileForAgent(''), null);
  assert.equal(profileForAgent(undefined), null);
});

import { parseArgs, ambiguousPaneMessage } from '../tools/mcf-msg.mjs';

// Missão #629 fase 3: flag --mission e ambiguidade explícita.
test('mcf-msg parseArgs separa --mission/--from/--origin da mensagem', () => {
  const parsed = parseArgs(['emily', 'revise', 'o plano',
    '--mission', '#629', '--from', 'Atlas',
    '--origin', 'https://muse.ai/thread/origem1']);
  assert.deepEqual(parsed.positional, ['emily', 'revise', 'o plano']);
  assert.equal(parsed.flags.mission, '629');
  assert.equal(parsed.flags.from, 'Atlas');
  assert.equal(parsed.flags.origin, 'https://muse.ai/thread/origem1');
  assert.throws(() => parseArgs(['emily', 'oi', '--mission', 'abc']),
    /missão inválida/);
  assert.throws(() => parseArgs(['emily', '--desconhecida', 'x']),
    /flag desconhecida/);
  assert.throws(() => parseArgs(['emily', 'oi', '--mission']),
    /exige um valor/);
});

test('mcf-msg mensagem de ambiguidade lista candidatos e a saída', () => {
  const text = ambiguousPaneMessage({
    message: 'Mais de um painel para emily; use --mission N ou o paneId.',
    candidates: [
      { paneId: 'pane-main', label: 'Muse · Emily', missionId: null, suspended: false },
      { paneId: 'pane-629', label: 'Emily · Missão #629', missionId: '629', suspended: true },
    ],
  });
  assert.match(text, /--mission N/);
  assert.match(text, /pane-629.*missão #629.*suspenso/);
});

test('R1 B1: token --algo dentro da mensagem e literal', () => {
  const parsed = parseArgs(['emily', 'rode', '--algo', 'agora', '--mission', '629']);
  assert.deepEqual(parsed.positional, ['emily', 'rode', '--algo', 'agora']);
  assert.equal(parsed.flags.mission, '629');
});
