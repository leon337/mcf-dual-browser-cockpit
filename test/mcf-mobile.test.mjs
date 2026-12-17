import test from 'node:test';
import assert from 'node:assert/strict';
import { createMobileServer, isAuthorized, agentView } from '../tools/mcf-mobile.mjs';

const AUTH = { 'tailscale-user-login': 'predixaibr@gmail.com' };
const panes = [
  { id: 'pane-1', profileId: 'carlos-mcf', label: 'Muse · Carlos', suspended: false, title: 'Conversa' },
  { id: 'pane-2', profileId: 'muse-emily', label: 'Muse · Emily', suspended: true, title: '' },
];

async function withServer(fn) {
  const sent = [];
  const call = async (method, p, body) => {
    if (p === '/v1/panes') return { status: 200, data: { panes } };
    if (p.startsWith('/v1/text')) return { status: 200, data: { page: { text: 'Carlos: olá Leandro' } } };
    if (p === '/v1/message') { sent.push(body); return { status: 200, data: { ok: true, deliveryConfirmed: true } }; }
    return { status: 404, data: {} };
  };
  const server = createMobileServer({ call });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base, sent); } finally { server.close(); }
}

test('auth exige identidade Tailscale na allowlist', () => {
  assert.equal(isAuthorized(AUTH), true);
  assert.equal(isAuthorized({}), false);
  assert.equal(isAuthorized({ 'tailscale-user-login': 'outro@example.com' }), false);
});

test('agentView usa nome pelo profileId, não pelo rótulo', () => {
  assert.equal(agentView(panes[0]).name, 'Carlos');
  assert.equal(agentView({ id: 'x', profileId: 'muse-emily', label: 'Gemini' }).name, 'Emily');
});

test('lista agentes, lê conversa e envia como Leandro pelo celular', async () => {
  await withServer(async (base, sent) => {
    const denied = await fetch(`${base}/api/agents`);
    assert.equal(denied.status, 401);

    const list = await (await fetch(`${base}/api/agents`, { headers: AUTH })).json();
    assert.deepEqual(list.agents.map(a => a.name), ['Carlos', 'Emily']);
    assert.equal(list.agents[1].suspended, true);

    const read = await (await fetch(`${base}/api/agents/pane-1/read`, { headers: AUTH })).json();
    assert.match(read.text, /olá Leandro/);

    const res = await fetch(`${base}/api/agents/pane-1/send`, {
      method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'oi Carlos' }),
    });
    assert.equal(res.status, 200);
    assert.equal(sent[0].pane, 'pane-1');
    assert.equal(sent[0].message, '[Leandro · celular · MCF Multichat] oi Carlos');

    const missing = await fetch(`${base}/api/agents/nope/read`, { headers: AUTH });
    assert.equal(missing.status, 404);
  });
});
