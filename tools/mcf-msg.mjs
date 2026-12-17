#!/usr/bin/env node
// mcf-msg — CLI de mensagens do MCF Multichat (sem GUI, sem roubar foco).
//
// Uso:
//   mcf-msg list
//   mcf-msg send <agente|profileId|pane> "mensagem" [--from Gemini]
//   mcf-msg read <agente|profileId|pane> [--chars 4000]
//   mcf-msg recovery <agente|profileId|pane>
//   mcf-msg status
//
// Fala com a Agent Bridge local (127.0.0.1:47831) usando o token efêmero
// da instância notebook. É o caminho oficial para Atlas, Gemini (via
// conector MCP) e MESTRE (Vision Lab) enviarem/receberem sem tocar na
// GUI do Leandro: o envio é em segundo plano e a leitura é só DOM.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Identidade do agente é o profileId canônico do painel (missão #614):
// nome do agente -> profileId. Perfil desconhecido nunca vira Atlas.
export const AGENTS = {
  atlas: 'vision-lab-web', sofia: 'muse-leonardo-paulo', emily: 'muse-emily',
  mestre: 'mestre-mcf', leo: 'leo-mcf', leonardo: 'leonardo-mcf',
  carlos: 'carlos-mcf', rafael: 'rafael-mcf', renato: 'renato-mcf',
  chatgpt: 'chat-main', gemini: 'gemini-main',
};

export function profileForAgent(target) {
  return AGENTS[String(target || '').toLowerCase()] || null;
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

async function call(method, p, body) {
  const { base, headers } = loadBridge();
  const r = await fetch(base + p, { method, headers,
    body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data };
}
async function resolvePane(target) {
  const profile = profileForAgent(target) || target;
  const { data } = await call('GET', '/v1/panes');
  const panes = data.panes || data || [];
  const pane = panes.find(p => p.profileId === profile || p.id === target);
  if (!pane) throw new Error(`agente/painel não encontrado: ${target}`);
  return pane;
}

async function main() {
  const [cmd, target, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'status') {
      console.log(JSON.stringify((await call('GET', '/health')).data, null, 2));
    } else if (cmd === 'list') {
      const { data } = await call('GET', '/v1/panes');
      for (const p of data.panes || []) {
        console.log(`${p.profileId}\t${p.id}\t${p.suspended ? 'suspenso' : 'ativo'}`);
      }
    } else if (cmd === 'send') {
      const fromIdx = rest.indexOf('--from');
      const from = fromIdx >= 0 ? rest[fromIdx + 1] : null;
      const message = rest.filter((_, i) => fromIdx < 0 || (i !== fromIdx && i !== fromIdx + 1)).join(' ');
      if (!message) throw new Error('mensagem vazia');
      const pane = await resolvePane(target);
      const final = from && !message.startsWith(`[${from}`) ? `[${from} · MCF Multichat] ${message}` : message;
      const { status, data } = await call('POST', '/v1/message', { pane: pane.id, message: final });
      console.log(JSON.stringify({ http: status, ...data }, null, 2));
      process.exit(data.ok ? 0 : 2);
    } else if (cmd === 'read') {
      const charsIdx = rest.indexOf('--chars');
      const chars = charsIdx >= 0 ? Number(rest[charsIdx + 1]) : 4000;
      const pane = await resolvePane(target);
      const { data } = await call('GET', `/v1/text?pane=${encodeURIComponent(pane.id)}`);
      const text = data.page?.text || data.text || '';
      console.log(text.slice(-chars));
    } else if (cmd === 'recovery') {
      const pane = await resolvePane(target);
      const { data } = await call('GET', `/v1/message-recovery?pane=${encodeURIComponent(pane.id)}`);
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.error('uso: mcf-msg list|status|send <agente> "msg" [--from X]|read <agente>|recovery <agente>');
      process.exit(1);
    }
  } catch (e) {
    console.error('erro:', e.message);
    process.exit(1);
  }
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
