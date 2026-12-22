#!/usr/bin/env node
// mcf-msg — CLI de mensagens do MCF Multichat (sem GUI, sem roubar foco).
//
// Uso:
//   mcf-msg list
//   mcf-msg sessions [--mission N]
//   mcf-msg send <agente|profileId|pane> "mensagem" [--from Gemini]
//   mcf-msg send <agente> "mensagem" --mission N [--from Atlas]
//                [--origin <url-da-thread|paneId>]
//   mcf-msg read <agente|profileId|pane> [--chars 4000] [--mission N]
//   mcf-msg recovery <agente|profileId|pane> [--mission N]
//   mcf-msg ack <OK-<missao>-<AGENTE>-<hex>|agente|pane>
//   mcf-msg status
//
// Com --mission N (missao MCF #629): a bridge abre/reusa a thread do par
// (missao, agente) — acordando painel suspenso — e o envelope carrega
// missao + thread de origem. Sem --mission e com mais de um painel do
// mesmo perfil, erro explicito de ambiguidade: nunca adivinhar painel.
//
// Fala com a Agent Bridge local (127.0.0.1:47831) usando o token efêmero
// da instância notebook. É o caminho oficial para Atlas, Gemini (via
// conector MCP) e MESTRE (Vision Lab) enviarem/receberem sem tocar na
// GUI do Leandro: o envio é em segundo plano e a leitura é só DOM.
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AGENT_PROFILES, normalizeMissionId, profileForAgent, resolveAgentPane,
  validateSender, MISSION_ACK_WINDOW_MS, MISSION_ACK_SEND_TIMEOUT_MS,
  ACK_STATUS_POLL_WINDOW_MS, ACK_STATUS_POLL_INTERVAL_MS,
} from '../src/main/mission-sessions.mjs';

// Identidade do agente é o profileId canônico do painel (missão #614):
// nome do agente -> profileId. Perfil desconhecido nunca vira Atlas.
export const AGENTS = AGENT_PROFILES;
export { profileForAgent, resolveAgentPane };

const VALUE_FLAGS = new Set(['--from', '--mission', '--origin', '--chars', '--ack-wait']);

/** Separa flags com valor dos posicionais; flag desconhecida é erro. */
export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) {
        throw new Error(`flag ${arg} exige um valor`);
      }
      flags[arg.slice(2)] = value;
      i++;
    } else if (arg.startsWith('--') && positional.length < 2) {
      throw new Error(`flag desconhecida: ${arg}`);
    } else {
      // Token --algo dentro do texto da mensagem e literal, nao flag.
      positional.push(arg);
    }
  }
  if (flags.from != null) {
    const sender = validateSender(flags.from);
    if (!sender.ok) {
      throw new Error(`--from inválido: ${flags.from} `
        + '(deve ser agente conhecido ou Leandro; identidade não é texto livre)');
    }
    flags.from = sender.sender;
  }
  if (flags.from === 'Max') verifyMaxWake(positional[1]);
  if (flags.mission != null) {
    const missionId = normalizeMissionId(flags.mission);
    if (!missionId) throw new Error(`missão inválida: ${flags.mission} (use --mission N)`);
    flags.mission = missionId;
  }
  return { positional, flags };
}


// Sender Max derivado de credencial (missao #674, Emily 2026-12-22): wake
// --from Max so sai com assinatura HMAC-SHA256 valida da credencial propria
// do relay (~/.config/mcf-rede-social/relay-token, 600). Sig ausente/invalida
// ou credencial ausente = fail-closed, nada e entregue. Sender forjado barrado.
export function verifyMaxWake(message) {
  const head = String(message ?? '').split('\n')[0];
  const field = (name) => head.match(new RegExp(`(?:^| )${name}=([^ ]+)`))?.[1];
  const id = field('id'); const para = field('para');
  const conversa = field('conversa'); const respondeA = field('responde-a');
  const sig = field('sig');
  let credential = null;
  try {
    credential = fs.readFileSync(
      path.join(os.homedir(), '.config/mcf-rede-social/relay-token'), 'utf8').trim() || null;
  } catch { credential = null; }
  if (!credential || !id || !para || !conversa || !respondeA || !sig) {
    throw new Error('--from Max barrado: wake sem assinatura/credencial do relay (fail-closed)');
  }
  const expected = crypto.createHmac('sha256', credential)
    .update(`${id}|max|${para}|${conversa}|${respondeA}`).digest('hex');
  if (sig.length !== expected.length
      || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) {
    throw new Error('--from Max barrado: assinatura invalida (sender forjado)');
  }
  return true;
}

export function ambiguousPaneMessage(result) {
  const lines = (result.candidates ?? []).map(candidate =>
    `  ${candidate.paneId}\t${candidate.label ?? ''}`
    + `${candidate.missionId ? `\tmissão #${candidate.missionId}` : ''}`
    + `${candidate.suspended ? '\tsuspenso' : ''}`);
  return `${result.message ?? 'painel ambíguo; nunca adivinhar painel'}\n`
    + `candidatos:\n${lines.join('\n')}`;
}

// Timeouts compativeis com a janela de ack da bridge (#629): janela
// do servidor 180s (latencia real medida > 120s), cliente de envio
// 240s, demais chamadas 30s. Constantes em mission-sessions.mjs.
export const CALL_TIMEOUT_MS = 30000;
export const SEND_TIMEOUT_MS = MISSION_ACK_SEND_TIMEOUT_MS;
export { MISSION_ACK_WINDOW_MS };

/**
 * Depois de mission_ack_not_received, quem chamou ainda obtem
 * accepted=true consultando o status (que re-verifica o DOM e
 * reconcilia ack tardio), sem reenviar. fetchAck(ackMarker) devolve
 * o corpo de GET /v1/message-ack. Retorna o ultimo status visto.
 */
export async function pollAckStatus(fetchAck, ackMarker, {
  windowMs = ACK_STATUS_POLL_WINDOW_MS,
  intervalMs = ACK_STATUS_POLL_INTERVAL_MS,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  const deadline = now() + Math.max(0, windowMs);
  let last = null;
  for (;;) {
    last = await fetchAck(ackMarker).catch(() => last);
    if (last?.accepted === true) return last;
    if (now() >= deadline) return last;
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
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

async function call(method, p, body, timeoutMs = CALL_TIMEOUT_MS) {
  const { base, headers } = loadBridge();
  const r = await fetch(base + p, { method, headers,
    signal: AbortSignal.timeout(timeoutMs),
    body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data };
}

async function listPanes() {
  const { data } = await call('GET', '/v1/panes');
  return data.panes || [];
}

async function resolvePane(target, missionId = null) {
  const panes = await listPanes();
  const result = resolveAgentPane({ panes, target, missionId });
  if (result.ok) return result.pane;
  if (result.error === 'ambiguous_pane' || result.error === 'ambiguous_mission_pane') {
    throw new Error(ambiguousPaneMessage(result));
  }
  if (result.error === 'mission_pane_not_found') {
    throw new Error(
      `sem painel da missão #${missionId} para ${target}; `
      + 'use send --mission para abrir/reusar a thread do par');
  }
  throw new Error(`agente/painel não encontrado: ${target}`);
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  try {
    const { positional, flags } = parseArgs(argv);
    const [target, ...messageParts] = positional;
    if (cmd === 'status') {
      console.log(JSON.stringify((await call('GET', '/health')).data, null, 2));
    } else if (cmd === 'list') {
      for (const p of await listPanes()) {
        console.log(`${p.profileId}\t${p.id}\t${p.suspended ? 'suspenso' : 'ativo'}`
          + `${p.missionId ? `\tmissão #${p.missionId}` : ''}\t${p.label ?? ''}`);
      }
    } else if (cmd === 'sessions') {
      const query = flags.mission ? `?mission=${flags.mission}` : '';
      const { status, data } = await call('GET', `/v1/mission-sessions${query}`);
      console.log(JSON.stringify({ http: status, ...data }, null, 2));
      process.exit(data.ok ? 0 : 2);
    } else if (cmd === 'send') {
      const message = messageParts.join(' ');
      if (!target) throw new Error('uso: mcf-msg send <agente> "mensagem" [--mission N]');
      if (!message) throw new Error('mensagem vazia');
      if (flags.mission) {
        // A bridge abre/reusa a thread do par e monta o envelope (#629).
        const agent = profileForAgent(target) ? target.toLowerCase() : null;
        if (!agent) {
          throw new Error(
            `--mission exige nome de agente conhecido (recebido: ${target}); `
            + 'identidade é o perfil canônico do agente');
        }
        const origin = flags.origin ?? null;
        if (origin && origin.includes('://')
            && !origin.startsWith('https://muse.ai/thread/')) {
          throw new Error(
            `--origin deve ser URL de thread muse.ai ou paneId (recebido: ${origin})`);
        }
        let { status, data } = await call('POST', '/v1/message', {
          missionId: flags.mission,
          agent,
          profileId: profileForAgent(agent),
          from: flags.from ?? null,
          originThreadUrl: origin && origin.startsWith('https://') ? origin : null,
          originPaneId: origin && !origin.startsWith('https://') ? origin : null,
          message,
        }, SEND_TIMEOUT_MS);
        // Ack tardio (#629): entregue sem ack na janela nao e reenvio;
        // consultar o status ate accepted=true (padrao +180s;
        // --ack-wait <segundos>, 0 desliga).
        const ackWaitSeconds = flags['ack-wait'] != null
          ? Number(flags['ack-wait']) : null;
        if (data?.error === 'mission_ack_not_received' && data.ackMarker
            && ackWaitSeconds !== 0) {
          const ack = await pollAckStatus(async (marker) => {
            const reply = await call('GET',
              `/v1/message-ack?ackMarker=${encodeURIComponent(marker)}`);
            return reply.data;
          }, data.ackMarker, {
            windowMs: Number.isFinite(ackWaitSeconds) && ackWaitSeconds > 0
              ? ackWaitSeconds * 1000 : ACK_STATUS_POLL_WINDOW_MS,
          });
          if (ack?.accepted === true) {
            status = 200;
            data = { ...data, ok: true, accepted: true, lateAck: true,
              ackStatus: ack.status, error: undefined };
          } else if (ack) {
            data = { ...data, ackStatus: ack.status ?? null };
          }
        }
        console.log(JSON.stringify({ http: status, ...data }, null, 2));
        process.exit(data.ok ? 0 : 2);
      }
      const pane = await resolvePane(target);
      const from = flags.from ?? null;
      const final = from && !message.startsWith(`[${from}`) ? `[${from} · MCF Multichat] ${message}` : message;
      const { status, data } = await call('POST', '/v1/message', { pane: pane.id, message: final }, SEND_TIMEOUT_MS);
      console.log(JSON.stringify({ http: status, ...data }, null, 2));
      process.exit(data.ok ? 0 : 2);
    } else if (cmd === 'ack') {
      if (!target) throw new Error('uso: mcf-msg ack <ackMarker|agente|pane>');
      const query = target.startsWith('OK-')
        ? `ackMarker=${encodeURIComponent(target)}`
        : `pane=${encodeURIComponent((await resolvePane(target)).id)}`;
      const { status, data } = await call('GET', `/v1/message-ack?${query}`);
      console.log(JSON.stringify({ http: status, ...data }, null, 2));
      process.exit(data.ok && data.accepted ? 0 : 2);
    } else if (cmd === 'read' || cmd === 'recovery') {
      // Com --mission, abrir/reusar pelo planner antes de acordar o
      // painel para leitura: tetos valem tambem na leitura (R1 M5).
      let missionPaneId = null;
      if (flags.mission && profileForAgent(target)) {
        const { data } = await call('POST', '/v1/mission-sessions/open', {
          missionId: flags.mission,
          agent: target.toLowerCase(),
          profileId: profileForAgent(target),
        });
        if (!data.ok) {
          throw new Error(`abertura da sessão da missão #${flags.mission} `
            + `recusada: ${data.error}${data.message ? ` — ${data.message}` : ''}`);
        }
        missionPaneId = data.paneId;
      }
      if (cmd === 'read') {
      const chars = flags.chars ? Number(flags.chars) : 4000;
      const pane = missionPaneId
        ? { id: missionPaneId }
        : await resolvePane(target, flags.mission ?? null);
      const { data } = await call('GET', `/v1/text?pane=${encodeURIComponent(pane.id)}`);
      const text = data.page?.text || data.text || '';
      console.log(text.slice(-chars));
      } else {
      const pane = missionPaneId
        ? { id: missionPaneId }
        : await resolvePane(target, flags.mission ?? null);
      const { data } = await call('GET', `/v1/message-recovery?pane=${encodeURIComponent(pane.id)}`);
      console.log(JSON.stringify(data, null, 2));
      }
    } else {
      console.error('uso: mcf-msg list|sessions [--mission N]|status'
        + '|send <agente> "msg" [--from X] [--mission N] [--origin URL|pane]'
        + '|read <agente> [--mission N]|recovery <agente> [--mission N]|ack <ackMarker|agente>');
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
