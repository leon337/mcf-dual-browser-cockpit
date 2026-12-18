import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalAgentBridge } from '../src/main/bridge.mjs';

// Rotas #629: registro consultavel, abertura idempotente e envio em modo
// missao (abre/reusa antes de enviar). O envio DOM em si ja e coberto
// pelos testes de bridge/wake; aqui o painel nao tem webContents, entao
// o resultado prova a abertura + o bloco mission na resposta.
test('bridge mission-sessions routes (#629)', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcf-bridge-629-'));
  const sessions = [{
    missionId: '629', agent: 'emily', profileId: 'muse-emily',
    paneId: 'pane-emily-629', threadUrl: 'https://muse.ai/thread/xyz',
    state: 'suspended', label: 'Emily · Missão #629',
  }];
  const openCalls = [];
  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => null,
    getPaneWebContents: () => null,
    listPanes: () => [{
      id: 'pane-emily-629', profileId: 'muse-emily',
      label: 'Emily · Missão #629', missionId: '629', agent: 'emily',
      suspended: false,
    }],
    listMissionSessions: ({ missionId, agent }) => sessions.filter(s =>
      (!missionId || s.missionId === missionId) && (!agent || s.agent === agent)),
    openMissionSession: async input => {
      openCalls.push(input);
      if (String(input.missionId) === '999') {
        return { ok: false, error: 'active_pane_ceiling', missionId: '999' };
      }
      return {
        ok: true, action: 'reuse', reused: true, wake: true, wakeMs: 42,
        missionId: String(input.missionId), agent: input.agent,
        profileId: 'muse-emily', label: 'Emily · Missão #629',
        paneId: 'pane-emily-629', threadUrl: 'https://muse.ai/thread/xyz',
        suspendedPaneIds: [],
      };
    },
    sweepMissionSessions: async ({ dryRun }) => ({
      ok: true, dryRun, candidates: ['pane-old'], suspendedPaneIds: [],
    }),
    captureDir: dir,
    instanceId: 'test-629',
    wakeBeforeSend: false,
  });
  await bridge.start(0);
  t.after(async () => { await bridge.stop(); rmSync(dir, { recursive: true }); });
  const url = `http://127.0.0.1:${bridge.port}`;
  const request = (route, body) => fetch(url + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${bridge.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  const listed = await (await request('/v1/mission-sessions?mission=629')).json();
  assert.equal(listed.ok, true);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].paneId, 'pane-emily-629');
  assert.equal((await request('/v1/mission-sessions?mission=abc')).status, 400);

  const openedResponse = await request('/v1/mission-sessions/open',
    { missionId: '629', agent: 'emily' });
  assert.equal(openedResponse.status, 200);
  const opened = await openedResponse.json();
  assert.equal(opened.action, 'reuse');
  assert.equal(opened.wake, true);

  const blockedResponse = await request('/v1/mission-sessions/open',
    { missionId: '999', agent: 'emily' });
  assert.equal(blockedResponse.status, 409);

  const sweep = await (await request('/v1/mission-sessions/sweep',
    { dryRun: true })).json();
  assert.deepEqual(sweep.candidates, ['pane-old']);

  // Envio em modo missao: abre/reusa primeiro; sem webContents o envio
  // falha de forma explicita, mas a resposta carrega o bloco mission.
  const sentResponse = await request('/v1/message', {
    missionId: '629', agent: 'emily', from: 'Atlas',
    originThreadUrl: 'https://muse.ai/thread/origem1',
    message: 'Emily, revise o plano.',
  });
  const sent = await sentResponse.json();
  assert.equal(sent.ok, false);
  assert.equal(sent.error, 'message_target_unavailable');
  assert.equal(sent.mission.missionId, '629');
  assert.equal(sent.mission.paneId, 'pane-emily-629');
  assert.equal(sent.mission.reused, true);
  assert.equal(openCalls.at(-1).agent, 'emily');
});
