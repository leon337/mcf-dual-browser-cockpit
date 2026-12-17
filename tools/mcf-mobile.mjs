#!/usr/bin/env node
// mcf-mobile — MCF Multichat no celular (missão MCF #619).
//
// Serviço leve (Node puro, sem dependências) em loopback que serve uma
// PWA mínima para ver os agentes e conversar com eles. Fala com a Agent
// Bridge local do cockpit (mesma rota do tools/mcf-msg.mjs): envio em
// segundo plano, sem roubar foco da GUI, sem segunda instância do
// Multichat. Exposição somente via Tailscale Serve (tailnet-only);
// nunca Funnel. Autenticação: identidade Tailscale injetada pelo Serve
// (header Tailscale-User-Login) contra allowlist — sem senha/token no
// celular e sem segredo no código.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PORT = Number(process.env.MCF_MOBILE_PORT || 8931);
export const ALLOWED_USERS = (process.env.MCF_MOBILE_USERS
  || 'predixaibr@gmail.com').split(',').map(s => s.trim()).filter(Boolean);

// Identidade do agente é o profileId canônico do painel, nunca o rótulo.
export const AGENT_NAMES = {
  'vision-lab-web': 'Atlas', 'muse-leonardo-paulo': 'Sofia',
  'muse-emily': 'Emily', 'mestre-mcf': 'Mestre', 'leo-mcf': 'Léo',
  'leonardo-mcf': 'Leonardo', 'carlos-mcf': 'Carlos',
  'rafael-mcf': 'Rafael', 'renato-mcf': 'Renato',
  'chat-main': 'ChatGPT', 'gemini-main': 'Gemini',
};

export function isAuthorized(headers, allowed = ALLOWED_USERS) {
  const login = String(headers?.['tailscale-user-login'] || '').trim();
  return Boolean(login) && allowed.includes(login);
}

export function agentView(pane) {
  return {
    id: pane.id,
    profileId: pane.profileId,
    name: AGENT_NAMES[pane.profileId] || pane.label || pane.profileId,
    label: pane.label || '',
    suspended: pane.suspended === true,
    title: pane.title || '',
  };
}

let bridge = null;
function loadBridge() {
  if (!bridge) {
    const cfgPath = path.join(os.homedir(),
      '.config/mcf-dual-browser-cockpit/instances/notebook/agent-bridge.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    bridge = {
      base: `http://127.0.0.1:${cfg.port || 47831}`,
      headers: { Authorization: `Bearer ${cfg.token}`,
        'X-MCF-Instance': 'notebook', 'Content-Type': 'application/json' },
    };
  }
  return bridge;
}

async function bridgeCall(method, p, body) {
  const { base, headers } = loadBridge();
  const r = await fetch(base + p, { method, headers,
    body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data };
}

const PAGE = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>MCF Multichat</title><link rel="manifest" href="manifest.webmanifest">
<meta name="theme-color" content="#0b1118">
<style>body{margin:0;font-family:system-ui;background:#0b1118;color:#e6eef8}
header{padding:14px 16px;font-weight:700;font-size:18px;border-bottom:1px solid #22314a}
.agent{display:flex;justify-content:space-between;padding:14px 16px;border-bottom:1px solid #1a2740;cursor:pointer}
.agent small{color:#8fa5bf}.on{color:#5fd68a}.off{color:#e0b45f}
#chat{display:none;flex-direction:column;height:100dvh}
#msgs{flex:1;overflow:auto;padding:12px;white-space:pre-wrap;font-size:14px;line-height:1.45}
form{display:flex;gap:8px;padding:10px;border-top:1px solid #22314a}
textarea{flex:1;border-radius:10px;border:1px solid #2d3b50;background:#101a29;color:#e6eef8;padding:10px;font-size:16px}
button{border:0;border-radius:10px;background:#2f6fed;color:#fff;padding:0 16px;font-size:15px}
#back{background:none;color:#9db8d8;padding:0 8px 0 0}</style></head><body>
<div id="list"><header>MCF Multichat</header><div id="agents">Carregando…</div></div>
<div id="chat"><header><button id="back">←</button><span id="who"></span></header>
<div id="msgs"></div><form id="send"><textarea id="text" rows="2" placeholder="Mensagem para o agente"></textarea>
<button>Enviar</button></form></div>
<script>
let current=null;
const $=id=>document.getElementById(id);
async function loadAgents(){
  const r=await fetch('api/agents'); const d=await r.json();
  $('agents').innerHTML=d.agents.map(a=>
    '<div class="agent" data-id="'+a.id+'"><div><b>'+a.name+'</b><br><small>'+a.profileId+'</small></div>'+
    '<span class="'+(a.suspended?'off':'on')+'">'+(a.suspended?'suspenso':'ativo')+'</span></div>').join('')
    || 'Nenhum painel aberto no computador.';
  document.querySelectorAll('.agent').forEach(el=>el.onclick=()=>open(el.dataset.id,
    d.agents.find(a=>a.id===el.dataset.id).name));
}
async function refresh(){
  if(!current)return;
  const r=await fetch('api/agents/'+encodeURIComponent(current)+'/read');
  const d=await r.json(); const m=$('msgs');
  const atBottom=m.scrollHeight-m.scrollTop-m.clientHeight<80;
  m.textContent=d.text||'(sem texto)';
  if(atBottom)m.scrollTop=m.scrollHeight;
}
async function open(id,name){current=id;$('who').textContent=name;
  $('list').style.display='none';$('chat').style.display='flex';
  $('msgs').textContent='Carregando…';await refresh();$('msgs').scrollTop=$('msgs').scrollHeight;}
$('back').onclick=()=>{current=null;$('chat').style.display='none';$('list').style.display='block';loadAgents();};
$('send').onsubmit=async e=>{e.preventDefault();const t=$('text').value.trim();if(!t||!current)return;
  $('text').value='';await fetch('api/agents/'+encodeURIComponent(current)+'/send',
  {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:t})});
  setTimeout(refresh,1500);};
setInterval(()=>{if(current)refresh();},6000);
loadAgents();
</script></body></html>`;

const MANIFEST = JSON.stringify({
  name: 'MCF Multichat', short_name: 'Multichat', start_url: '.',
  display: 'standalone', background_color: '#0b1118', theme_color: '#0b1118',
  icons: [],
});

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

export function createMobileServer({ call = bridgeCall, allowed = ALLOWED_USERS } = {}) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const route = url.pathname.replace(/\/+$/, '') || '/';
      if (route === '/health') return sendJson(res, 200, { ok: true, service: 'mcf-mobile' });
      if (!isAuthorized(req.headers, allowed)) {
        return sendJson(res, 401, { ok: false, error: 'unauthorized_tailnet_identity' });
      }
      if (route === '/' || route === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store' });
        return res.end(PAGE);
      }
      if (route === '/manifest.webmanifest') {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
        return res.end(MANIFEST);
      }
      if (route === '/api/agents' && req.method === 'GET') {
        const { data } = await call('GET', '/v1/panes');
        return sendJson(res, 200, { ok: true, agents: (data.panes || []).map(agentView) });
      }
      const read = route.match(/^\/api\/agents\/([^/]+)\/read$/);
      if (read && req.method === 'GET') {
        const pane = await resolvePaneWith(call, decodeURIComponent(read[1]));
        const { data } = await call('GET', `/v1/text?pane=${encodeURIComponent(pane.id)}`);
        const text = data.page?.text || data.text || '';
        return sendJson(res, 200, { ok: true, agent: agentView(pane),
          text: text.slice(-8000) });
      }
      const send = route.match(/^\/api\/agents\/([^/]+)\/send$/);
      if (send && req.method === 'POST') {
        const pane = await resolvePaneWith(call, decodeURIComponent(send[1]));
        const body = await readJsonBody(req);
        const message = String(body.message || '').trim();
        if (!message) return sendJson(res, 400, { ok: false, error: 'mensagem_vazia' });
        if (message.length > 8000) return sendJson(res, 400, { ok: false, error: 'mensagem_longa' });
        const final = message.startsWith('[Leandro') ? message
          : `[Leandro · celular · MCF Multichat] ${message}`;
        const { status, data } = await call('POST', '/v1/message',
          { pane: pane.id, message: final });
        return sendJson(res, data.ok ? 200 : 502,
          { ok: Boolean(data.ok), http: status, delivery: data });
      }
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (error) {
      return sendJson(res, error.status || 500,
        { ok: false, error: String(error.message || error) });
    }
  });
}

async function resolvePaneWith(call, id) {
  const { data } = await call('GET', '/v1/panes');
  const pane = (data.panes || []).find(p => p.id === id);
  if (!pane) throw Object.assign(new Error('painel não encontrado'), { status: 404 });
  return pane;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 65536) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { reject(new Error('json_invalido')); } });
    req.on('error', reject);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createMobileServer().listen(PORT, '127.0.0.1', () => {
    console.log(`mcf-mobile em http://127.0.0.1:${PORT} (expor só via Tailscale Serve tailnet-only)`);
  });
}
