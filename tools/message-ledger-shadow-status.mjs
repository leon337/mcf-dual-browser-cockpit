#!/usr/bin/env node
// Status/ack do shadow do ledger via Agent Bridge local.
// Uso:
//   node tools/message-ledger-shadow-status.mjs
//   node tools/message-ledger-shadow-status.mjs ack <id> <accepted|working|completed> <ackHash>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cfg = JSON.parse(fs.readFileSync(path.join(
  os.homedir(), '.config/mcf-dual-browser-cockpit/instances/notebook/agent-bridge.json',
), 'utf8'));
const base = `http://127.0.0.1:${cfg.port || 47831}`;
const headers = {
  Authorization: `Bearer ${cfg.token}`,
  'X-MCF-Instance': 'notebook',
  'Content-Type': 'application/json',
};

const [cmd, id, performative, ackHash] = process.argv.slice(2);
const response = cmd === 'ack'
  ? await fetch(`${base}/v1/ledger-shadow/ack`, {
    method: 'POST', headers, body: JSON.stringify({ id, performative, ackHash }),
  })
  : await fetch(`${base}/v1/ledger-shadow/status`, { headers });
console.log(JSON.stringify({ http: response.status, ...(await response.json()) }, null, 2));
