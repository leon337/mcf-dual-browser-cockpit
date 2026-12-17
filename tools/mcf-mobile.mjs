#!/usr/bin/env node
// mcf-mobile — MCF Multichat no celular (missões MCF #619 e #623).
//
// Serviço leve (Node puro, sem dependências) em loopback que serve uma
// PWA mínima com dois modos complementares:
//  1. Conversar (#619): lista agentes, lê a conversa e envia mensagem
//     pela Agent Bridge, sem roubar foco da GUI.
//  2. Painel ao vivo (#623): transmite só o painel real do agente
//     escolhido (captura JPEG via bridge) com relay de toque, rolagem
//     e teclado. A sessão continua no computador, no perfil isolado de
//     cada agente — nunca copia cookies/login para o celular.
// Exposição somente via Tailscale Serve (tailnet-only); nunca Funnel.
// Autenticação: identidade Tailscale injetada pelo Serve (header
// Tailscale-User-Login) contra allowlist — sem senha/token no celular.
// Só funciona com o Multichat aberto no computador; a UI avisa quando
// estiver fechado.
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

// Descritor da Agent Bridge (porta/token) muda a cada restart do
// cockpit: relê quando o arquivo muda e tenta de novo uma vez se a
// chamada falhar, em vez de cachear para sempre (#623).
let bridge = null;
let bridgeMtimeMs = 0;
function loadBridge(force = false) {
  const cfgPath = path.join(os.homedir(),
    '.config/mcf-dual-browser-cockpit/instances/notebook/agent-bridge.json');
  const mtimeMs = fs.statSync(cfgPath).mtimeMs;
  if (force || !bridge || mtimeMs !== bridgeMtimeMs) {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    bridgeMtimeMs = mtimeMs;
    bridge = {
      base: `http://127.0.0.1:${cfg.port || 47831}`,
      headers: { Authorization: `Bearer ${cfg.token}`,
        'X-MCF-Instance': 'notebook', 'Content-Type': 'application/json' },
    };
  }
  return bridge;
}

async function bridgeCall(method, p, body) {
  // Retry apenas quando seguro: GET (idempotente) ou 401 (nao executou,
  // token velho apos restart). POST que falhou na rede pode ter
  // executado — repetir duplicaria mensagem/input (#623 revisao R1).
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { base, headers } = loadBridge(attempt > 0);
      const r = await fetch(base + p, { method, headers,
        signal: AbortSignal.timeout(10000),
        body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
      if (r.status === 401 && attempt === 0) continue;
      return { status: r.status, data };
    } catch (error) {
      if (method !== 'GET' || attempt === 1) {
        throw Object.assign(new Error('cockpit_fechado'), { status: 503, cause: error });
      }
    }
  }
  throw Object.assign(new Error('cockpit_fechado'), { status: 503 });
}

const PAGE = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>MCF Multichat</title><link rel="manifest" href="manifest.webmanifest">
<meta name="theme-color" content="#0b1118">
<style>body{margin:0;font-family:system-ui;background:#0b1118;color:#e6eef8}
header{padding:14px 16px;font-weight:700;font-size:18px;border-bottom:1px solid #22314a}
.agent{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid #1a2740}
.agent small{color:#8fa5bf}.on{color:#5fd68a}.off{color:#e0b45f}
.agent .acts{display:flex;gap:8px}
.agent button{padding:10px 12px;font-size:14px}
.agent button.live{background:#7a3ff2}
#chat,#live{display:none;flex-direction:column;height:100dvh}
#msgs{flex:1;overflow:auto;padding:12px;white-space:pre-wrap;font-size:14px;line-height:1.45}
form{display:flex;gap:8px;padding:10px;border-top:1px solid #22314a}
textarea,input{flex:1;border-radius:10px;border:1px solid #2d3b50;background:#101a29;color:#e6eef8;padding:10px;font-size:16px}
button{border:0;border-radius:10px;background:#2f6fed;color:#fff;padding:0 16px;font-size:15px}
.back{background:none;color:#9db8d8;padding:0 8px 0 0}
#frameWrap{flex:1;overflow:hidden;background:#000;display:flex;align-items:flex-start;justify-content:center;touch-action:none}
#frame{width:100%;height:auto;display:block;user-select:none;-webkit-user-drag:none}
#liveStatus{padding:6px 12px;font-size:13px;color:#8fa5bf;border-top:1px solid #22314a}
#kbd{display:flex;gap:8px;padding:10px;border-top:1px solid #22314a}
#kbd button{padding:0 12px}
.notice{padding:16px;color:#e0b45f;line-height:1.5}</style></head><body>
<div id="list"><header>MCF Multichat</header><div id="agents">Carregando…</div></div>
<div id="chat"><header><button class="back" id="backChat">←</button><span id="who"></span></header>
<div id="msgs"></div><form id="send"><textarea id="text" rows="2" placeholder="Mensagem para o agente"></textarea>
<button>Enviar</button></form></div>
<div id="live"><header><button class="back" id="backLive">←</button><span id="whoLive"></span></header>
<div id="frameWrap"><img id="frame" alt="Painel ao vivo do agente"></div>
<div id="liveStatus">Conectando ao painel…</div>
<div id="kbd"><input id="kbdText" placeholder="Digitar no painel" autocomplete="off">
<button id="kbdInsert">Inserir</button><button id="kbdEnter">Enter</button><button id="kbdBack">⌫</button></div></div>
<script>
let current=null, live=null, viewport={width:1280,height:900}, frameTimer=null, frameUrl=null, wasSuspended=false, liveGen=0;
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const $=id=>document.getElementById(id);
async function loadAgents(){
  const r=await fetch('api/agents'); const d=await r.json();
  if(!d.ok){$('agents').innerHTML='<div class="notice">O Multichat está fechado no computador. Abra ele lá e atualize esta página — o celular é a janela, o trabalho acontece no computador.</div>';return;}
  $('agents').innerHTML=d.agents.map(a=>
    '<div class="agent"><div><b>'+esc(a.name)+'</b> <span class="'+(a.suspended?'off':'on')+'">'+(a.suspended?'suspenso':'ativo')+'</span><br><small>'+esc(a.profileId)+'</small></div>'+
    '<div class="acts"><button data-chat="'+a.id+'">Conversar</button>'+
    '<button class="live" data-live="'+a.id+'">Painel ao vivo</button></div></div>').join('')
    || '<div class="notice">Nenhum painel aberto no computador.</div>';
  document.querySelectorAll('[data-chat]').forEach(el=>el.onclick=()=>openChat(el.dataset.chat,
    d.agents.find(a=>a.id===el.dataset.chat).name));
  document.querySelectorAll('[data-live]').forEach(el=>el.onclick=()=>{const a=d.agents.find(x=>x.id===el.dataset.live);
    openLive(a.id,a.name,a.suspended);});
}
async function refresh(){
  if(!current)return;
  const r=await fetch('api/agents/'+encodeURIComponent(current)+'/read');
  const d=await r.json(); const m=$('msgs');
  const atBottom=m.scrollHeight-m.scrollTop-m.clientHeight<80;
  m.textContent=d.text||'(sem texto)';
  if(atBottom)m.scrollTop=m.scrollHeight;
}
async function openChat(id,name){current=id;$('who').textContent=name;
  $('list').style.display='none';$('chat').style.display='flex';
  $('msgs').textContent='Carregando…';await refresh();$('msgs').scrollTop=$('msgs').scrollHeight;}
$('backChat').onclick=()=>{current=null;$('chat').style.display='none';$('list').style.display='block';loadAgents();};
$('send').onsubmit=async e=>{e.preventDefault();const t=$('text').value.trim();if(!t||!current)return;
  $('text').value='';await fetch('api/agents/'+encodeURIComponent(current)+'/send',
  {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:t})});
  setTimeout(refresh,1500);};
setInterval(()=>{if(current)refresh();},6000);

// --- Painel ao vivo (#623): um painel por vez, fps adaptativo ---
async function fetchFrame(gen){
  if(gen!==liveGen)return;
  if(!live||document.hidden){frameTimer=setTimeout(()=>fetchFrame(gen),800);return;}
  const t0=performance.now();
  try{
    const w=Math.min(1100,Math.max(480,Math.round(innerWidth*devicePixelRatio)));
    const r=await fetch('api/agents/'+encodeURIComponent(live)+'/frame',
      {method:'POST',headers:{'Content-Type':'application/json'},
       body:JSON.stringify({width:w,quality:55})});
    if(!r.ok)throw new Error('frame '+r.status);
    viewport={width:Number(r.headers.get('x-viewport-width'))||viewport.width,
              height:Number(r.headers.get('x-viewport-height'))||viewport.height};
    const blob=await r.blob();
    const url=URL.createObjectURL(blob);
    $('frame').src=url;
    if(frameUrl)URL.revokeObjectURL(frameUrl);
    frameUrl=url;
    $('liveStatus').textContent='Painel ao vivo · toque para clicar, arraste para rolar';
  }catch(e){
    $('liveStatus').textContent='Sem imagem — o Multichat pode ter fechado no computador.';
  }
  const dt=performance.now()-t0;
  if(gen===liveGen)frameTimer=setTimeout(()=>fetchFrame(gen),Math.max(120,Math.min(1500,450-dt)));
}
function openLive(id,name,suspended){live=id;wasSuspended=!!suspended;
  $('whoLive').textContent=name+' · painel ao vivo';
  $('list').style.display='none';$('live').style.display='flex';
  $('liveStatus').textContent=suspended?'Acordando o painel no computador…':'Conectando ao painel…';
  fetchFrame(++liveGen);}
async function closeLive(){
  const id=live, suspend=wasSuspended; live=null; liveGen++;
  clearTimeout(frameTimer);
  $('live').style.display='none';$('list').style.display='block';
  if(id&&suspend){try{await fetch('api/agents/'+encodeURIComponent(id)+'/suspend',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});}catch(e){}}
  loadAgents();}
$('backLive').onclick=closeLive;
addEventListener('pagehide',()=>{
  if(live&&wasSuspended){
    navigator.sendBeacon('api/agents/'+encodeURIComponent(live)+'/suspend',
      new Blob(['{}'],{type:'application/json'}));
  }
});
let inputChain=Promise.resolve();
function sendInput(body){
  if(!live)return;
  const id=live;
  inputChain=inputChain.then(async()=>{
    try{
      const r=await fetch('api/agents/'+encodeURIComponent(id)+'/input',
        {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      if(!r.ok)$('liveStatus').textContent='Input recusado pelo computador ('+r.status+').';
    }catch(e){$('liveStatus').textContent='Input nao chegou ao computador.';}
  });
}
function paneCoords(e){
  const r=$('frame').getBoundingClientRect();
  const fx=Math.max(0,Math.min(1,(e.clientX-r.left)/r.width));
  const fy=Math.max(0,Math.min(1,(e.clientY-r.top)/r.height));
  return {x:Math.round(fx*viewport.width),y:Math.round(fy*viewport.height)};
}
let touchStart=null;
const wrap=$('frameWrap');
wrap.addEventListener('pointerdown',e=>{touchStart={x:e.clientX,y:e.clientY,t:Date.now()};});
wrap.addEventListener('pointerup',e=>{
  if(!touchStart)return;
  const dx=e.clientX-touchStart.x, dy=e.clientY-touchStart.y;
  const c=paneCoords(e);
  if(Math.abs(dy)>24&&Math.abs(dy)>Math.abs(dx)){
    sendInput({kind:'scroll',x:c.x,y:c.y,deltaY:Math.round(-dy*3)});
  }else if(Math.hypot(dx,dy)<12){
    sendInput({kind:'click',x:c.x,y:c.y});
  }
  touchStart=null;
});
wrap.addEventListener('wheel',e=>{e.preventDefault();const c=paneCoords(e);
  sendInput({kind:'scroll',x:c.x,y:c.y,deltaY:Math.round(e.deltaY)});},{passive:false});
$('kbdInsert').onclick=()=>{const t=$('kbdText').value;if(!t)return;$('kbdText').value='';
  sendInput({kind:'text',text:t});};
$('kbdText').addEventListener('keydown',e=>{if(e.key==='Enter')$('kbdInsert').click();});
$('kbdEnter').onclick=()=>sendInput({kind:'key',key:'Enter'});
$('kbdBack').onclick=()=>sendInput({kind:'key',key:'Backspace'});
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
      if (req.method === 'POST') {
        // Anti-CSRF (#623 revisao R1): identidade Tailscale sozinha nao
        // basta; POST simples de outro site nao pode disparar input.
        const ct = String(req.headers['content-type'] || '');
        if (!ct.startsWith('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'json_required' });
        }
        const origin = req.headers.origin;
        if (origin) {
          let originHost = '';
          try { originHost = new URL(origin).host; } catch {}
          if (!originHost || originHost !== req.headers.host) {
            return sendJson(res, 403, { ok: false, error: 'origin_nao_permitida' });
          }
        }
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
        try {
          const { data } = await call('GET', '/v1/panes');
          return sendJson(res, 200, { ok: true, agents: (data.panes || []).map(agentView) });
        } catch {
          return sendJson(res, 200, { ok: false, error: 'cockpit_fechado', agents: [] });
        }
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
      // Painel ao vivo (#623): frame JPEG binário do painel real.
      const frame = route.match(/^\/api\/agents\/([^/]+)\/frame$/);
      if (frame && req.method === 'POST') {
        const pane = await resolvePaneWith(call, decodeURIComponent(frame[1]));
        const body = await readJsonBody(req);
        const { status, data } = await call('POST', '/v1/capture-inline', {
          pane: pane.id,
          width: Number(body.width) || 900,
          quality: Number(body.quality) || 55,
        });
        if (!data.ok || !data.data) {
          return sendJson(res, status === 200 ? 502 : status,
            { ok: false, error: data.error || 'frame_indisponivel' });
        }
        const jpeg = Buffer.from(data.data, 'base64');
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-store',
          'Content-Length': jpeg.length,
          'X-Viewport-Width': String(data.viewport?.width || data.width || ''),
          'X-Viewport-Height': String(data.viewport?.height || data.height || ''),
          'X-Was-Suspended': data.wasSuspended ? '1' : '0',
        });
        return res.end(jpeg);
      }
      const input = route.match(/^\/api\/agents\/([^/]+)\/input$/);
      if (input && req.method === 'POST') {
        const pane = await resolvePaneWith(call, decodeURIComponent(input[1]));
        const body = await readJsonBody(req);
        const kind = String(body.kind || '');
        if (!['click', 'scroll', 'text', 'key'].includes(kind)) {
          return sendJson(res, 400, { ok: false, error: 'unsupported_kind' });
        }
        const payload = { pane: pane.id, kind,
          x: Math.max(0, Math.round(Number(body.x) || 0)),
          y: Math.max(0, Math.round(Number(body.y) || 0)) };
        if (kind === 'scroll') payload.deltaY = Number(body.deltaY) || 0;
        if (kind === 'text') payload.text = String(body.text || '').slice(0, 2000);
        if (kind === 'key') payload.key = String(body.key || '');
        const { status, data } = await call('POST', '/v1/inline-input', payload);
        return sendJson(res, data.ok ? 200 : status,
          { ok: Boolean(data.ok), error: data.error || null });
      }
      const suspend = route.match(/^\/api\/agents\/([^/]+)\/suspend$/);
      if (suspend && req.method === 'POST') {
        const pane = await resolvePaneWith(call, decodeURIComponent(suspend[1]));
        const { status, data } = await call('POST', '/v1/panes/suspend',
          { pane: pane.id });
        return sendJson(res, data.ok ? 200 : status,
          { ok: Boolean(data.ok), error: data.error || null });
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
