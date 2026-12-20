// Painel tempo real MCF (prototipo isolado, somente leitura).
// Projecao do ledger: sem corpo/payload, so id/hash/estado/latencia.
// Stack: Node puro do cockpit, sem React/Vue nem duplicar /api/social.
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const dbPath = process.env.LEDGER_DB
  || `${process.env.HOME}/.config/mcf-dual-browser-cockpit/instances/notebook/message-ledger-shadow.sqlite3`;
const port = Number(process.env.PORT || 8917);

function snapshot() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const messages = db.prepare(
      `SELECT id, conversation_id, seq, from_agent, to_agent, state,
              payload_hash, responde_a, created_at, updated_at
       FROM messages ORDER BY created_at DESC LIMIT 100`).all();
    const events = db.prepare('SELECT COUNT(*) AS n FROM events').get();
    return { at: new Date().toISOString(), events: events.n, messages };
  } finally { db.close(); }
}

const page = `<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>MCF Agentes</title>
<body style="font-family:system-ui;background:#111;color:#eee;padding:16px">
<header><h1>MCF Agentes</h1><nav>Feed · Agentes · Gates · Logs</nav></header><div id=meta></div><main><section aria-label=Feed><ul id=feed></ul></section></main>
<script>
async function tick(){
  const d = await (await fetch('/api')).json();
  meta.textContent = 'events ' + d.events + ' · ' +
    new Date(d.at).toLocaleString('pt-BR',{timeZone:'America/Recife'});
  const esc=(x)=>String(x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); feed.innerHTML = d.messages.map(m =>
    '<li><b>'+esc(m.from_agent)+' → '+esc(m.to_agent)+'</b> '+esc(m.state)+
    ' <small>'+esc(m.id)+' · '+String(m.payload_hash).slice(0,8)+
    (m.responde_a ? ' · responde-a '+esc(m.responde_a) : '')+'</small></li>').join('');
}
tick(); setInterval(tick, 2000);
</script>`;

createServer((req, res) => {
  if (req.url === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = () => res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    send(); const t = setInterval(send, 2000);
    req.on('close', () => clearInterval(t));
  } else if (req.url === '/api') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(snapshot()));
  } else {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page);
  }
}).listen(port, '127.0.0.1', () => console.log(`painel http://127.0.0.1:${port}`));
