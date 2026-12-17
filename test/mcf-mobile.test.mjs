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

test('painel ao vivo: frame JPEG binário, input e suspend (#623)', async () => {
  const calls = [];
  const jpeg = Buffer.from([0xff, 0xd8, 7, 0xff, 0xd9]);
  const call = async (method, p, body) => {
    calls.push({ method, p, body });
    if (p === '/v1/panes') return { status: 200, data: { panes } };
    if (p === '/v1/capture-inline') return { status: 200, data: {
      ok: true, data: jpeg.toString('base64'), width: 800, height: 563,
      viewport: { width: 1280, height: 900 }, wasSuspended: true } };
    if (p === '/v1/inline-input') return { status: 200, data: { ok: true } };
    if (p === '/v1/panes/suspend') return { status: 200, data: { ok: true } };
    return { status: 404, data: {} };
  };
  const server = createMobileServer({ call });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const denied = await fetch(`${base}/api/agents/pane-2/frame`, { method: 'POST' });
    assert.equal(denied.status, 401);

    const frame = await fetch(`${base}/api/agents/pane-2/frame`, {
      method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ width: 800, quality: 50 }),
    });
    assert.equal(frame.status, 200);
    assert.equal(frame.headers.get('content-type'), 'image/jpeg');
    assert.equal(frame.headers.get('x-viewport-width'), '1280');
    assert.equal(frame.headers.get('x-was-suspended'), '1');
    assert.deepEqual(Buffer.from(await frame.arrayBuffer()), jpeg);
    const captureCall = calls.find(c => c.p === '/v1/capture-inline');
    assert.equal(captureCall.body.pane, 'pane-2');

    const input = await fetch(`${base}/api/agents/pane-2/input`, {
      method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'click', x: 100, y: 200 }),
    });
    assert.equal(input.status, 200);
    const bad = await fetch(`${base}/api/agents/pane-2/input`, {
      method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'eval', x: 0, y: 0 }),
    });
    assert.equal(bad.status, 400);

    const suspend = await fetch(`${base}/api/agents/pane-2/suspend`, {
      method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(suspend.status, 200);
    assert.ok(calls.some(c => c.p === '/v1/panes/suspend' && c.body.pane === 'pane-2'));
  } finally { server.close(); }
});

test('cockpit fechado: lista avisa em vez de quebrar (#623)', async () => {
  const call = async () => { throw Object.assign(new Error('cockpit_fechado'), { status: 503 }); };
  const server = createMobileServer({ call });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const list = await (await fetch(`${base}/api/agents`, { headers: AUTH })).json();
    assert.equal(list.ok, false);
    assert.equal(list.error, 'cockpit_fechado');
    assert.deepEqual(list.agents, []);
  } finally { server.close(); }
});


test('anti-CSRF: POST sem JSON ou com Origin estranha é recusado (#623)', async () => {
  const call = async (method, p) => p === '/v1/panes'
    ? { status: 200, data: { panes } } : { status: 200, data: { ok: true } };
  const server = createMobileServer({ call });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const simples = await fetch(`${base}/api/agents/pane-1/input`, {
      method: 'POST', headers: { ...AUTH, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ kind: 'key', key: 'Enter' }),
    });
    assert.equal(simples.status, 415);
    const estranha = await fetch(`${base}/api/agents/pane-1/input`, {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ kind: 'key', key: 'Enter' }),
    });
    assert.equal(estranha.status, 403);
    const legitima = await fetch(`${base}/api/agents/pane-1/input`, {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ kind: 'key', key: 'Enter' }),
    });
    assert.equal(legitima.status, 200);
  } finally { server.close(); }
});
