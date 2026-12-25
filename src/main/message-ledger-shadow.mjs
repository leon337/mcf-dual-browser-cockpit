// Shadow observer do ledger na Agent Bridge (E2E triângulo, 2026-12-20).
//
// Contrato shadow: observa e registra no ledger sem bloquear nem mandar
// no fluxo atual. Toda observação é best-effort (try/catch no chamador e
// aqui dentro): erro do shadow nunca altera o resultado do envio/ack.
// Rollback por flag sem restart: a presença do arquivo flagFile liga a
// observação; remover o arquivo desliga na próxima observação, com o
// comportamento atual exato. Recriar o arquivo religa.
//
// Autoridade: o observador roda dentro da bridge (único escritor) e só
// registra mensagens do triângulo Emily/Atlas/Mestre endereçadas aos
// painéis/perfis canônicos. Remetente vem do envelope MCF v2 observado
// no envio que a bridge executou; ack semântico só entra com ack_hash
// D4 correto apresentado pelo destinatário (rota /v1/ledger-shadow/ack)
// ou pelo ack medido da bridge (ackMarker aceito).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';

import { MessageLedger, ackHash, payloadHash } from './message-ledger.mjs';

export const SHADOW_TRIANGLE = Object.freeze({
  emily: { profileId: 'muse-emily', paneId: 'pane-a5648a4c98' },
  atlas: { profileId: 'vision-lab-web', paneId: 'pane-a3662b9a4a' },
  mestre: { profileId: 'mestre-mcf', paneId: 'pane-3f26ea1186' },
});

export const SHADOW_CONFIG = Object.freeze({
  mode: 'shadow',
  deadlineMs: 600_000, // operacional conclusao; aceite/p95 nos thresholds
  leaseMs: 600_000,
  backoffScheduleMs: [5_000, 15_000, 45_000],
  agentCardTtlMs: 900_000,
  thresholds: {
    deliveredMaxMs: 15_000,
    acceptedMaxMs: 90_000,
    ackP95MaxMs: 60_000,
    pssAlertDeltaMb: 300,
    pssFailAfter5MinDeltaMb: 300,
    pssFailPeakDeltaMb: 600,
  },
});

const PRINCIPALS = {
  'shadow:bridge': { agentId: 'bridge', profileId: 'bridge', role: 'bridge' },
  'shadow:emily': { agentId: 'emily', profileId: 'muse-emily', role: 'agent' },
  'shadow:atlas': { agentId: 'atlas', profileId: 'vision-lab-web', role: 'agent' },
  'shadow:mestre': { agentId: 'mestre', profileId: 'mestre-mcf', role: 'agent' },
};

export function parseMcfEnvelope(message) {
  const match = String(message || '').match(/\[MCF v2\]\s+([^\n]*)/);
  if (!match) return null;
  const fields = {};
  for (const token of match[1].trim().split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq > 0) fields[token.slice(0, eq)] = token.slice(eq + 1);
  }
  if (!fields.id || !fields.de || !fields.para) return null;
  return {
    id: fields.id,
    performative: fields.tipo || 'request',
    risk: fields.nivel || 'T1',
    fromAgent: fields.de.toLowerCase(),
    toAgent: fields.para.toLowerCase(),
    conversationId: fields.conversa || null,
    respondsTo: fields['responde-a'] || null,
  };
}

export class LedgerShadowObserver {
  constructor({ dbPath, flagFile, stateFile, sweepIntervalMs = 5000, now = () => Date.now() }) {
    this.dbPath = dbPath;
    this.flagFile = flagFile;
    this.stateFile = stateFile || (dbPath ? dbPath + '.observer.json' : null);
    this.now = now;
    this.ledger = null;
    this.initialized = false;
    this.metrics = {
      observedSends: 0,
      duplicateSuppressed: 0,
      delivered: [],
      accepted: [],
      errors: [],
    };
    this.sentAt = new Map();
    this.pendingQueued = new Map();
    this.stateError = null;
    this.#loadState();
    // Sweep proativo por timer: fila nao depende de consulta de status.
    this.sweepTimer = sweepIntervalMs > 0
      ? setInterval(() => { try { this.sweep(); } catch { /* best-effort */ } }, sweepIntervalMs)
      : null;
    this.sweepTimer?.unref?.();
  }

  // Projecao por replay: reconstrói metricas de entrega/ack e fila a
  // partir dos eventos/mensagens do ledger. Duplicata suprimida nao e
  // evento do ledger; esse contador vem do estado duravel do observador.
  rebuildFromEvents() {
    const ledger = this.#ensure();
    const events = ledger.listEvents();
    const delivered = [];
    const accepted = [];
    const sentAt = new Map();
    const deliveredAt = new Map();
    for (const e of events) {
      const at = Date.parse(e.created_at);
      if (e.event_type === 'message_enqueued') sentAt.set(e.message_id, at);
      const data = e.data_json ? JSON.parse(e.data_json) : e.data;
      if (e.event_type === 'message_state_changed' && data?.toState === 'delivered_unacked') {
        delivered.push({ id: e.message_id, at });
        deliveredAt.set(e.message_id, at);
      }
      if (e.event_type === 'message_state_changed' && data?.toState === 'accepted') {
        const started = deliveredAt.get(e.message_id) || sentAt.get(e.message_id);
        accepted.push({ id: e.message_id, latencyMs: started ? at - started : null });
      }
    }
    this.metrics = {
      ...this.metrics,
      observedSends: events.filter((e) => e.event_type === 'message_enqueued').length,
      duplicateSuppressed: Math.max(this.metrics.duplicateSuppressed || 0, events.filter((e) => e.event_type === 'duplicate_suppressed').length),
      delivered,
      accepted,
    };
    for (const m of ledger.listMessages()) {
      if (m.state === 'queued' && !this.pendingQueued.has(m.id)) {
        const expected = SHADOW_TRIANGLE[m.to_agent];
        if (expected) this.pendingQueued.set(m.id, { pane: expected.paneId, result: { ok: true, replayed: true } });
      }
    }
    const dupEvents = events.filter((e) => e.event_type === 'duplicate_suppressed').length;
    const baselineEvent = events.find((e) => e.event_type === 'config_recorded'
      && JSON.parse(e.data_json || '{}').config?.baselineDuplicateSuppressed);
    const baselineValue = baselineEvent
      ? JSON.parse(baselineEvent.data_json).config.baselineDuplicateSuppressed : 0;
    this.metrics.duplicateSuppressed = Math.max(
      this.metrics.duplicateSuppressed || 0, dupEvents, baselineValue);
    if (this.metrics.duplicateSuppressed > dupEvents && !baselineEvent) {
      ledger.recordConfig('shadow:bridge', {
        baselineDuplicateSuppressed: this.metrics.duplicateSuppressed,
        origem: 'observer.json transicao shadow',
        snapshotHash: createHash('sha256').update(JSON.stringify(this.metrics)).digest('hex'),
        ator: 'shadow:bridge',
      });
    }
    this.#saveState();
    return { stateHash: ledger.stateHash(), events: events.length };
  }

  // Estado duravel do observador: fila pendente + metricas sobrevivem a
  // restart do cockpit. O ledger continua a fonte de verdade das
  // mensagens; este arquivo guarda so a entrega ja executada aguardando
  // despacho e os contadores/latencias acumulados.
  #loadState() {
    try {
      if (!this.stateFile || !existsSync(this.stateFile)) return;
      const saved = JSON.parse(readFileSync(this.stateFile, 'utf8'));
      if (saved.metrics) this.metrics = { ...this.metrics, ...saved.metrics };
      for (const [id, pending] of Object.entries(saved.pendingQueued || {})) {
        this.pendingQueued.set(id, pending);
      }
      for (const [id, at] of Object.entries(saved.sentAt || {})) {
        this.sentAt.set(id, at);
      }
    } catch (error) { this.stateError = String(error?.message || error); }
  }

  #saveState() {
    try {
      if (!this.stateFile) return;
      const tmp = this.stateFile + '.tmp';
      writeFileSync(tmp, JSON.stringify({
        metrics: this.metrics,
        pendingQueued: Object.fromEntries(this.pendingQueued),
        sentAt: Object.fromEntries(this.sentAt),
      }), { mode: 0o600 });
      renameSync(tmp, this.stateFile);
    } catch { /* best-effort: shadow nunca quebra o fluxo */ }
  }

  enabled() {
    return !this.stateError && Boolean(this.flagFile) && existsSync(this.flagFile);
  }

  #ensure() {
    if (!this.ledger) {
      this.ledger = new MessageLedger({
        dbPath: this.dbPath,
        now: this.now,
        authenticate: (token) => PRINCIPALS[token] || null,
        leaseMs: SHADOW_CONFIG.leaseMs,
        backoffScheduleMs: SHADOW_CONFIG.backoffScheduleMs,
      });
    }
    if (!this.initialized) {
      for (const [agentId, { profileId }] of Object.entries(SHADOW_TRIANGLE)) {
        this.ledger.registerAgent('shadow:bridge', {
          agentId, profileId, cardVersion: '1.0',
          capabilities: ['ack-semantico', 'shadow-e2e'],
          cardTtlMs: SHADOW_CONFIG.agentCardTtlMs,
        });
      }
      for (const [from, to] of [['emily', 'atlas'], ['atlas', 'mestre'], ['mestre', 'emily']]) {
        try {
          this.ledger.openConversation('shadow:bridge', {
            id: `conv-${from}-${to}`,
            participants: [from, to],
            missionId: 'e2e-triangulo-shadow',
          });
        } catch { /* conversa já aberta em execução anterior */ }
      }
      this.ledger.recordConfig('shadow:bridge', { ...SHADOW_CONFIG });
      this.initialized = true;
      this.lastCardRenewal = this.now();
      try { this.rebuildFromEvents(); } catch (error) { this.stateError = 'replay: ' + String(error?.message || error); }
    } else if (this.now() - (this.lastCardRenewal || 0) > SHADOW_CONFIG.agentCardTtlMs / 2) {
      // Renovacao fail-closed: sem card valido nao ha enqueue/ack.
      for (const [agentId, { profileId }] of Object.entries(SHADOW_TRIANGLE)) {
        this.ledger.registerAgent('shadow:bridge', {
          agentId, profileId, cardVersion: '1.0',
          capabilities: ['ack-semantico', 'shadow-e2e'],
          cardTtlMs: SHADOW_CONFIG.agentCardTtlMs,
        });
      }
      this.lastCardRenewal = this.now();
    }
    return this.ledger;
  }

  // Observa um envio executado pela bridge. Nunca lança.
  observeSend({ pane, message, result } = {}) {
    try {
      if (!this.enabled()) return { shadow: false };
      const envelope = parseMcfEnvelope(message);
      if (!envelope) return { shadow: true, ignored: 'sem-envelope' };
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(envelope.id)) {
        return { shadow: true, ignored: 'envelope-template-ou-invalido' };
      }
      const { fromAgent, toAgent } = envelope;
      const cycle = { emily: 'atlas', atlas: 'mestre', mestre: 'emily' };
      if (cycle[fromAgent] !== toAgent) {
        return { shadow: true, ignored: 'fora-do-escopo-ciclo' };
      }
      const ledger = this.#ensure();
      const conversationId = envelope.conversationId
        && envelope.conversationId.startsWith('conv-')
        ? envelope.conversationId
        : `conv-${fromAgent}-${toAgent}`;
      const existing = ledger.getMessage(envelope.id);
      if (existing
        && existing.from_agent === fromAgent
        && existing.to_agent === toAgent
        && existing.payload_hash === payloadHash({ body: String(message) })) {
        ledger.recordDuplicateSuppressed(`shadow:${fromAgent}`, envelope.id);
        this.metrics.duplicateSuppressed += 1;
        this.#saveState();
        return { shadow: true, status: 'duplicate_suppressed', id: envelope.id };
      }
      const sent = ledger.enqueue(`shadow:${fromAgent}`, {
        id: envelope.id,
        conversationId,
        toAgent,
        performative: envelope.performative === 'completed' ? 'completed' : 'request',
        risk: ['T0', 'T1', 'T2'].includes(envelope.risk) ? envelope.risk : 'T1',
        payload: { body: String(message) },
        respondsTo: envelope.respondsTo,
        deadline: new Date(this.now() + ({ T0: 300_000, T1: 600_000, T2: 1_800_000 }[envelope.risk] || SHADOW_CONFIG.deadlineMs)).toISOString(),
      });
      if (sent.status === 'duplicate_suppressed') {
        this.metrics.duplicateSuppressed += 1;
        this.#saveState();
        return { shadow: true, status: 'duplicate_suppressed', id: envelope.id };
      }
      if (envelope.risk === 'T2') {
        this.metrics.observedSends += 1;
        this.#saveState();
        return { shadow: true, status: 'input_required', id: envelope.id };
      }
      this.metrics.observedSends += 1;
      this.sentAt.set(envelope.id, this.now());
      const expected = SHADOW_TRIANGLE[toAgent];
      const observedProfileId = pane === expected.paneId
        ? expected.profileId
        : `unexpected-pane:${pane}`;
      let dispatched;
      try {
        dispatched = ledger.dispatch('shadow:bridge', envelope.id, {
          observedProfileId,
        });
      } catch (error) {
        if (error?.code !== 'in_flight_conflict') throw error;
        this.pendingQueued.set(envelope.id, { pane, result });
        this.#saveState();
        return { shadow: true, status: 'queued', id: envelope.id };
      }
      if (dispatched.status === 'failed_closed') {
        return { shadow: true, status: 'failed_closed', id: envelope.id };
      }
      if (dispatched.status === 'queued') {
        // Uma em voo por conversa: guarda a entrega ja executada pela
        // bridge para despachar no ack da anterior (dispatcher shadow).
        this.pendingQueued.set(envelope.id, { pane, result });
        this.#saveState();
        return { shadow: true, status: 'queued', id: envelope.id };
      }
      if (result?.ok || result?.deliveryConfirmed || result?.domPresent) {
        ledger.markDeliveredUnacked('shadow:bridge', envelope.id);
        if (envelope.risk === 'T2') {
          ledger.transition(`shadow:${toAgent}`, envelope.id, 'accepted', { ackHash: ackHash({ id: envelope.id, payloadHash: payloadHash({ body: String(message) }), performative: 'accepted', fromAgent, toAgent }) });
          ledger.transition(`shadow:${toAgent}`, envelope.id, 'input_required', { ackHash: ackHash({ id: envelope.id, payloadHash: payloadHash({ body: String(message) }), performative: 'input_required', fromAgent, toAgent }) });
          this.metrics.delivered.push({ id: envelope.id, at: this.now() });
          this.#saveState();
          return { shadow: true, status: 'input_required', id: envelope.id };
        }
        const earlyRaw = (this.metrics.earlyAcks || {})[envelope.id];
        const early = earlyRaw && this.now() - earlyRaw.at <= 90_000 ? earlyRaw : null;
        if (early && early.pane === pane) {
          delete this.metrics.earlyAcks[envelope.id];
          ledger.transition(`shadow:${toAgent}`, envelope.id, 'accepted', { ackHash: ackHash({ id: envelope.id, payloadHash: payloadHash({ body: String(message) }), performative: 'accepted', fromAgent, toAgent }) });
          this.metrics.delivered.push({ id: envelope.id, at: this.now() });
          this.#saveState();
          return { shadow: true, status: 'accepted', id: envelope.id, earlyAck: true };
        }
        this.metrics.delivered.push({ id: envelope.id, at: this.now() });
        this.#saveState();
        return { shadow: true, status: 'delivered_unacked', id: envelope.id };
      }
      return { shadow: true, status: 'dispatching', id: envelope.id };
    } catch (error) {
      this.metrics.errors.push({ where: 'observeSend', error: String(error?.code || error?.message || error) });
      return { shadow: true, error: String(error?.code || error?.message || error) };
    }
  }

  // Ack semântico apresentado pelo destinatário com ack_hash D4.
  observeAck({ id, performative = 'accepted', ackHash: provided } = {}) {
    try {
      if (!this.enabled()) return { shadow: false };
      const ledger = this.#ensure();
      const message = ledger.getMessage(id);
      if (!message) return { shadow: true, error: 'unknown_message', id };
      const result = ledger.transition(`shadow:${message.to_agent}`, id, performative, {
        ackHash: provided,
      });
      this.#dispatchNextQueued(ledger, message.conversation_id);
      if (performative === 'accepted') {
        const started = this.sentAt.get(id);
        this.metrics.accepted.push({
          id,
          latencyMs: started ? this.now() - started : null,
        });
      }
      this.#saveState();
      return { shadow: true, status: result.status, id };
    } catch (error) {
      this.metrics.errors.push({ where: 'observeAck', error: String(error?.code || error?.message || error) });
      // Expiracao/terminal tambem libera a fila: despacha a proxima queued.
      try {
        const ledger = this.#ensure();
        const message = ledger.getMessage(id);
        if (message) this.#dispatchNextQueued(ledger, message.conversation_id);
      } catch { /* best-effort */ }
      this.#saveState();
      return { shadow: true, error: String(error?.code || error?.message || error), id };
    }
  }

  // Ack automatico na leitura: bridge detectou leitura no painel do
  // destinatario; registra accepted D4 sem polling nem registro manual.
  // Idempotente: leitura repetida nao duplica transicao nem metrica.
  observeRead({ id, readerPane, readerAgent, readerProfile } = {}) {
    try {
      if (!this.enabled()) return { shadow: false };
      const ledger = this.#ensure();
      const message = ledger.getMessage(id);
      if (!message) return { shadow: true, error: 'unknown_message', id };
      const expected = SHADOW_TRIANGLE[message.to_agent];
      if (!expected || readerAgent !== message.to_agent
        || readerPane !== expected.paneId || readerProfile !== expected.profileId) {
        return { shadow: true, status: 'failed_closed', error: 'reader_mismatch', id };
      }
      if (message.state !== 'delivered_unacked') {
        return { shadow: true, status: message.state, id, duplicate: true };
      }
      const hash = ackHash({
        id, payloadHash: message.payload_hash, performative: 'accepted',
        fromAgent: message.from_agent, toAgent: message.to_agent,
      });
      return this.observeAck({ id, performative: 'accepted', ackHash: hash });
    } catch (error) {
      return { shadow: true, error: String(error?.code || error?.message || error), id };
    }
  }

  // Sweep: expira in-flight vencida e despacha queued sem depender de ack.
  sweep() {
    if (!this.enabled()) return { shadow: false };
    const ledger = this.#ensure();
    for (const conv of ['conv-emily-atlas', 'conv-atlas-mestre', 'conv-mestre-emily']) {
      const msgs = ledger.listMessages().filter((m) => m.conversation_id === conv);
      const inflight = msgs.find((m) => ['dispatching', 'delivered_unacked', 'accepted', 'working'].includes(m.state));
      if (inflight && inflight.deadline && Date.parse(inflight.deadline) < this.now()
        && ['dispatching', 'delivered_unacked'].includes(inflight.state)) {
        try {
          ledger.transition('shadow:' + inflight.to_agent, inflight.id, 'expired', {
            ackHash: ackHash({ id: inflight.id, payloadHash: inflight.payload_hash, performative: 'expired', fromAgent: inflight.from_agent, toAgent: inflight.to_agent }),
          });
        } catch { /* expired_ack registra expiracao no ledger */ }
      }
      this.#dispatchNextQueued(ledger, conv);
    }
    this.#saveState();
    return { shadow: true, swept: true };
  }

  // Despacha a proxima queued da conversa apos ack/completed.
  #dispatchNextQueued(ledger, conversationId) {
    const next = ledger.listMessages()
      .filter((m) => m.conversation_id === conversationId && m.state === 'queued')
      .sort((a, b) => a.seq - b.seq)[0];
    if (!next) return;
    const pending = this.pendingQueued.get(next.id);
    if (!pending) return;
    const expected = SHADOW_TRIANGLE[next.to_agent];
    const observedProfileId = pending.pane === expected.paneId
      ? expected.profileId : 'unexpected-pane:' + pending.pane;
    let dispatched;
    try {
      dispatched = ledger.dispatch('shadow:bridge', next.id, { observedProfileId });
    } catch (error) {
      if (error?.code === 'in_flight_conflict') return;
      if (error?.code === 'deadline_passed') {
        this.pendingQueued.delete(next.id);
        this.#saveState();
        return this.#dispatchNextQueued(ledger, conversationId);
      }
      throw error;
    }
    this.pendingQueued.delete(next.id);
    this.#saveState();
    if (dispatched.status === 'failed_closed') return;
    if (pending.result?.ok || pending.result?.deliveryConfirmed || pending.result?.domPresent) {
      ledger.markDeliveredUnacked('shadow:bridge', next.id);
      const earlyRaw = (this.metrics.earlyAcks || {})[next.id];
      const early = earlyRaw && this.now() - earlyRaw.at <= 90_000 ? earlyRaw : null;
      if (next.risk === 'T2') {
        ledger.transition(`shadow:${next.to_agent}`, next.id, 'accepted', { ackHash: ackHash({ id: next.id, payloadHash: next.payload_hash, performative: 'accepted', fromAgent: next.from_agent, toAgent: next.to_agent }) });
        ledger.transition(`shadow:${next.to_agent}`, next.id, 'input_required', { ackHash: ackHash({ id: next.id, payloadHash: next.payload_hash, performative: 'input_required', fromAgent: next.from_agent, toAgent: next.to_agent }) });
      } else if (early && early.pane === pending.pane) {
        delete this.metrics.earlyAcks[next.id];
        ledger.transition(`shadow:${next.to_agent}`, next.id, 'accepted', { ackHash: ackHash({ id: next.id, payloadHash: next.payload_hash, performative: 'accepted', fromAgent: next.from_agent, toAgent: next.to_agent }) });
      }
      this.metrics.delivered.push({ id: next.id, at: this.now() });
      this.#saveState();
    }
  }

  // Ack medido da bridge (ackMarker aceito no painel do destinatário).
  observeBridgeAck(entry) {
    try {
      if (!this.enabled() || !entry?.accepted) return { shadow: false };
      const marker = String(entry.ackMarker || '');
      const ledger = this.#ensure();
      let id = marker.startsWith('shadow:') ? marker.slice('shadow:'.length) : null;
      if (!id) {
        const m = marker.match(/msg-[A-Za-z0-9-]+/);
        if (m) id = m[0];
      }
      if (!id && marker) {
        return { shadow: true, status: 'failed_closed', error: 'marker_sem_vinculo' };
      }
      if (!id) {
        // Ack real sem marker MCF: reconcilia com a entregue nao ackada
        // mais recente enderecada ao pane detectado pela bridge.
        const reader = Object.entries(SHADOW_TRIANGLE)
          .find(([, v]) => v.paneId === entry.pane)?.[0];
        const pending = ledger.listMessages()
          .filter((x) => ['delivered_unacked','queued','dispatching'].includes(x.state) && x.to_agent === reader)
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        if (pending.length > 1) return { shadow: true, status: 'failed_closed', error: 'ack_ambiguo_multiplas_pendentes' };
        id = pending[0]?.id || null;
      }
      if (!id) return { shadow: true, ignored: 'ack-sem-mensagem-pendente' };
      if (!ledger.getMessage(id)) {
        this.metrics.earlyAcks = this.metrics.earlyAcks || {};
        // sweep stale registrado
        for (const [k, v] of Object.entries(this.metrics.earlyAcks)) {
          if (this.now() - v.at > 90_000) { delete this.metrics.earlyAcks[k]; this.metrics.earlyAckDiscarded = (this.metrics.earlyAckDiscarded || 0) + 1; }
        }
        if (Object.keys(this.metrics.earlyAcks).length >= 100) {
          this.metrics.earlyAckDiscarded = (this.metrics.earlyAckDiscarded || 0) + 1;
          this.#saveState();
          return { shadow: true, status: 'early_ack_discarded_overflow', id };
        }
        this.metrics.earlyAcks[id] = { pane: entry.pane, at: this.now() };
        this.#saveState();
        return { shadow: true, status: 'early_ack_buffered', id };
      }
      const message = ledger.getMessage(id);
      if (!message || message.state !== 'delivered_unacked') {
        this.metrics.earlyAcks = this.metrics.earlyAcks || {};
        // sweep stale registrado
        for (const [k, v] of Object.entries(this.metrics.earlyAcks)) {
          if (this.now() - v.at > 90_000) { delete this.metrics.earlyAcks[k]; this.metrics.earlyAckDiscarded = (this.metrics.earlyAckDiscarded || 0) + 1; }
        }
        if (Object.keys(this.metrics.earlyAcks).length >= 100) {
          this.metrics.earlyAckDiscarded = (this.metrics.earlyAckDiscarded || 0) + 1;
          this.#saveState();
          return { shadow: true, status: 'early_ack_discarded_overflow', id };
        }
        this.metrics.earlyAcks[id] = { pane: entry.pane, at: this.now() };
        this.#saveState();
        return { shadow: true, status: 'early_ack_buffered', id };
      }
      // Leitura real detectada pela bridge: reader derivado do pane
      // observado, nao declarado pelo chamador.
      const reader = Object.entries(SHADOW_TRIANGLE)
        .find(([, v]) => v.paneId === entry.pane);
      return this.observeRead({
        id,
        readerPane: entry.pane,
        readerAgent: reader?.[0],
        readerProfile: reader?.[1]?.profileId,
      });
    } catch (error) {
      this.metrics.errors.push({ where: 'observeBridgeAck', error: String(error?.code || error?.message || error) });
      return { shadow: true, error: String(error?.code || error?.message || error) };
    }
  }

  status() {
    if (this.enabled()) this.sweep();
    const base = {
      shadow: true,
      enabled: this.enabled(),
      stateError: this.stateError,
      config: SHADOW_CONFIG,
      metrics: {
        ...this.metrics,
        ackP95Ms: (() => {
          const lat = this.metrics.accepted.map((a) => a.latencyMs).filter((v) => v != null).sort((a, b) => a - b);
          return lat.length ? lat[Math.min(lat.length - 1, Math.ceil(lat.length * 0.95) - 1)] : null;
        })(),
        ackMaxMs: this.metrics.accepted.reduce((mx, a) => Math.max(mx, a.latencyMs || 0), 0) || null,
        ackWindow9P95Ms: (() => {
          const lat = this.metrics.accepted.slice(-9).map((a) => a.latencyMs)
            .filter((v) => v != null).sort((a, b) => a - b);
          return lat.length ? lat[Math.min(lat.length - 1, Math.ceil(lat.length * 0.95) - 1)] : null;
        })(),
      },
    };
    if (!this.ledger) return { ...base, initialized: false };
    const messages = this.ledger.listMessages();
    return {
      ...base,
      initialized: this.initialized,
      chain: (() => { try { return this.ledger.verifyChain(); } catch (e) { this.stateError = this.stateError || String(e?.message || e); return { ok: false, error: String(e?.message || e) }; } })(),
      stateHash: this.ledger.stateHash(),
      events: (() => { try { return this.ledger.listEvents().length; } catch { return null; } })(),
      messages: messages.map((m) => ({
        id: m.id, conversationId: m.conversation_id, seq: m.seq,
        from: m.from_agent, to: m.to_agent, state: m.state,
        attempts: m.attempts, payloadHash: m.payload_hash,
      })),
    };
  }

  exportJsonl() {
    return this.ledger ? this.ledger.exportJsonl() : '';
  }

  close() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    try { this.ledger?.close(); } catch { /* já fechado */ }
    this.ledger = null;
    this.initialized = false;
  }
}
