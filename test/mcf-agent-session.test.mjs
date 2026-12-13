import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const TOOL = fileURLToPath(new URL('../tools/mcf-agent-session', import.meta.url));

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'mcf-agent-session-'));
  const repo = path.join(root, 'repo');
  const agentes = path.join(repo, 'docs', 'agentes');
  mkdirSync(agentes, { recursive: true });
  writeFileSync(path.join(agentes, 'README.md'), [
    '# Agentes',
    '',
    '| Nº | Agente | Função oficial | Contrato |',
    '|---:|---|---|---|',
    '| 1 | Emily | Auditoria Independente | [`EMILY.md`](./EMILY.md) |',
    '| 2 | Sofia | Arquitetura de Software | [`SOFIA.md`](./SOFIA.md) |',
    '',
  ].join('\n'));
  writeFileSync(path.join(agentes, 'EMILY.md'), '# Contrato do Agente Emily\n');
  writeFileSync(path.join(agentes, 'SOFIA.md'), '# Contrato do Agente Sofia\n');
  return {
    env: {
      ...process.env,
      MCF_REPO_PATH: repo,
      MCF_AGENT_SESSION_STATE: path.join(root, 'state', 'sessions.json'),
    },
    sofiaDigest: createHash('sha256').update('# Contrato do Agente Sofia\n').digest('hex'),
  };
}

async function run(env, args) {
  try {
    const { stdout } = await execFileAsync('python3', [TOOL, ...args], { env });
    return { code: 0, body: JSON.parse(stdout) };
  } catch (error) {
    return { code: error.code, body: JSON.parse(error.stdout) };
  }
}

test('mcf-agent-session list reads canonical registry with live digests', async () => {
  const { env, sofiaDigest } = fixture();
  const { code, body } = await run(env, ['list']);
  assert.equal(code, 0);
  assert.equal(body.ok, true);
  assert.equal(body.agents.length, 2);
  const sofia = body.agents.find(agent => agent.agentId === 'Sofia');
  assert.equal(sofia.role, 'Arquitetura de Software');
  assert.equal(sofia.contractRef, 'docs/agentes/SOFIA.md');
  assert.equal(sofia.contractDigest, sofiaDigest);
});

test('mcf-agent-session create/show/mark-open/mark-failed/list-sessions round-trip', async () => {
  const { env } = fixture();
  const created = await run(env, [
    'create', '--agent', 'sofia', '--surface', 'dual-browser-pane:workspace',
    '--mission', 'MCF-DUAL-AGENT-IDENTITY-001', '--objective', 'Atuar como Sofia',
  ]);
  assert.equal(created.code, 0);
  assert.equal(created.body.agentId, 'Sofia');
  assert.equal(created.body.surfaceState, 'CREATED');
  assert.ok(created.body.sessionId);
  assert.ok(created.body.traceId);
  assert.match(created.body.bootstrap, /MCF_AGENT_READY agent_id=Sofia session_id=/);

  const shown = await run(env, ['show', '--session', created.body.sessionId]);
  assert.equal(shown.body.sessionId, created.body.sessionId);
  assert.equal(shown.body.bootstrap, created.body.bootstrap);

  const opened = await run(env, [
    'mark-open', '--session', created.body.sessionId,
    '--chat-url', 'https://chatgpt.com/c/abc',
  ]);
  assert.equal(opened.body.surfaceState, 'OPEN');
  assert.equal(opened.body.chatUrl, 'https://chatgpt.com/c/abc');

  const failed = await run(env, [
    'mark-failed', '--session', created.body.sessionId, '--error', 'boom',
  ]);
  assert.equal(failed.body.surfaceState, 'FAILED');
  assert.equal(failed.body.bootstrapError, 'boom');

  const listed = await run(env, ['list-sessions', '--limit', '10']);
  assert.equal(listed.body.sessions.length, 1);
  assert.equal(listed.body.sessions[0].sessionId, created.body.sessionId);
});

test('mcf-agent-session fails closed on unknown agent and missing registry', async () => {
  const { env } = fixture();
  const unknown = await run(env, ['create', '--agent', 'Ninguem', '--surface', 'chatgpt']);
  assert.notEqual(unknown.code, 0);
  assert.equal(unknown.body.ok, false);
  assert.equal(unknown.body.error, 'mcf_agent_unknown');

  const missing = await run(
    { ...env, MCF_REPO_PATH: path.join(tmpdir(), 'mcf-repo-que-nao-existe') },
    ['list'],
  );
  assert.notEqual(missing.code, 0);
  assert.equal(missing.body.error, 'mcf_agent_registry_missing');
});
