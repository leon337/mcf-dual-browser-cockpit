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
