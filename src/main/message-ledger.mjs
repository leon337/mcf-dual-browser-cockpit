// MCF message ledger v0.3 — prototype, not wired into the live bridge.
//
// Corrections from Emily's independent audit of commit 3836539 (2026-12-20),
// which blocked live E2E/integration until fixed and retested:
// - Authority is never caller-declared. Every mutation takes an opaque
//   `auth` token resolved by an injected authenticator (the bridge binding
//   agent<->profile in production); actor/profile/role derive from it.
//   There is no ack() helper computing the recipient's hash for them.
// - Idempotency compares the whole envelope, not just id+payload.
// - Payloads are never persisted or exported: only hash, size and an
//   optional external reference.
// - Events form a hash chain (prev_hash/event_hash) and projections have
//   a verifiable state hash. ack_hash uses Mestre's arbitrated D4 formula:
//   SHA-256(msg_id|hash_payload|performative|de_agent|para_agent).
// - Arbitrated defaults: baton lease 10min, retry backoff 5s/15s/45s,
//   Agent Card versioned with 15min TTL, strict risk/performative enums,
//   and dispatch requires the observed recipient profile (fail closed).
// - Deadlines are enforced (late ack => expired_ack), retries have a cap
//   and backoff, the baton lease is distinct from the message deadline,
//   input_required returns the baton to the sender, SQLite uses WAL +
//   busy_timeout + bounded busy retry, and canonicalization is strict
//   (no volatile-key stripping, no lossy values).

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const STATES = Object.freeze([
  'queued',
  'dispatching',
  'delivered_unacked',
  'accepted',
  'working',
  'input_required',
  'uncertain',
  'completed',
  'refused',
  'expired',
  'cancelled',
  'superseded',
  'failed_closed',
]);

export const TERMINAL_STATES = Object.freeze([
  'completed',
  'refused',
  'expired',
  'cancelled',
  'superseded',
  'failed_closed',
]);

export const TRANSITIONS = Object.freeze({
  queued: ['dispatching', 'cancelled', 'expired', 'superseded', 'failed_closed'],
  dispatching: ['delivered_unacked', 'uncertain', 'cancelled', 'expired', 'failed_closed'],
  delivered_unacked: ['accepted', 'refused', 'uncertain', 'cancelled', 'expired', 'superseded', 'failed_closed'],
  accepted: ['working', 'completed', 'refused', 'input_required', 'uncertain', 'cancelled'],
  working: ['completed', 'refused', 'input_required', 'uncertain', 'cancelled'],
  input_required: ['queued', 'working', 'completed', 'cancelled', 'uncertain'],
  uncertain: ['queued', 'delivered_unacked', 'accepted', 'failed_closed', 'expired'],
  completed: [],
  refused: [],
  expired: [],
  cancelled: [],
  superseded: [],
  failed_closed: [],
});

const IN_FLIGHT = new Set([
  'dispatching',
  'delivered_unacked',
  'accepted',
  'working',
  'uncertain',
]);

const RECIPIENT_STATES = new Set([
  'accepted',
  'working',
  'completed',
  'refused',
  'input_required',
]);

const GENESIS_HASH = '0'.repeat(64);

export class LedgerError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

// Strict canonicalization: sorted keys, no dropped fields, no lossy
// values. Anything JSON cannot represent exactly is rejected instead of
// silently colliding with something else.
export function canonicalize(value, path = '$') {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new LedgerError('non_canonical_payload', `${path}: non-finite number`);
    }
    return Object.is(value, -0) ? '-0' : value;
  }
  if (Array.isArray(value)) {
    return value.map((item, i) => canonicalize(item, `${path}[${i}]`));
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new LedgerError('non_canonical_payload', `${path}: non-plain object`);
    }
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) {
        throw new LedgerError('non_canonical_payload', `${path}.${key}: undefined`);
      }
      out[key] = canonicalize(value[key], `${path}.${key}`);
    }
    return out;
  }
  throw new LedgerError('non_canonical_payload', `${path}: unsupported type ${typeof value}`);
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function payloadHash(payload) {
  return sha256Hex(canonicalJson(payload));
}

// Mestre's arbitrated D4 formula, reiterated 2026-12-20:
// SHA-256(msg_id|hash_payload|performative|de_agent|para_agent)
export function ackHash({ id, payloadHash: hash, performative, fromAgent, toAgent }) {
  if (!fromAgent || !toAgent) {
    throw new LedgerError('ack_hash_agents_required',
      'ack_hash requires fromAgent and toAgent (D4 formula)');
  }
  return sha256Hex(`${id}|${hash}|${performative}|${fromAgent}|${toAgent}`);
}

export const RISKS = Object.freeze(['T0', 'T1', 'T2']);
export const PERFORMATIVES = Object.freeze([
  'request', 'query', 'propose', 'inform', 'ack', 'agree', 'refuse',
  'not-understood', 'working', 'input-required', 'completed', 'failed', 'cancel',
]);
export const DEFAULT_LEASE_MS = 10 * 60_000;
export const DEFAULT_BACKOFF_SCHEDULE_MS = Object.freeze([5_000, 15_000, 45_000]);
export const AGENT_CARD_TTL_MS = 15 * 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  ledger_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  message_id TEXT,
  conversation_id TEXT,
  actor_agent TEXT,
  data_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  event_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  agent_id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'ready',
  last_seen_at TEXT,
  card_version TEXT,
  card_capabilities_json TEXT,
  card_issued_at TEXT,
  card_expires_at TEXT
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  mission_id TEXT,
  participants_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  seq_next INTEGER NOT NULL DEFAULT 1,
  turn_holder TEXT,
  baton_message_id TEXT,
  lease_expires_at TEXT,
  max_turns INTEGER,
  deadline TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  performative TEXT NOT NULL,
  risk TEXT NOT NULL DEFAULT 'T1',
  payload_hash TEXT NOT NULL,
  payload_ref TEXT,
  payload_size INTEGER NOT NULL,
  responde_a TEXT,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  deadline TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (conversation_id, seq)
);
`;

export class MessageLedger {
  // authenticate(token) -> { agentId, profileId, role } | null
  // Roles: 'bridge' (transport/registry), 'agent', 'leandro'.
  constructor({
    dbPath = ':memory:',
    now = () => Date.now(),
    authenticate,
    leaseMs = DEFAULT_LEASE_MS,
    maxAttempts = 4,
    backoffScheduleMs = DEFAULT_BACKOFF_SCHEDULE_MS,
    busyTimeoutMs = 5_000,
  } = {}) {
    if (typeof authenticate !== 'function') {
      throw new LedgerError(
        'authenticator_required',
        'MessageLedger requires an injected authenticator; caller-declared identity is not accepted',
      );
    }
    this.authenticate = authenticate;
    this.now = now;
    this.leaseMs = leaseMs;
    this.maxAttempts = maxAttempts;
    this.backoffScheduleMs = [...backoffScheduleMs];
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${Number(busyTimeoutMs)};`);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = FULL;');
    }
    this.db.exec(SCHEMA);
    this.#migrate();
  }

  // Additive migration for ledger files created by earlier prototypes.
  #migrate() {
    const columns = this.db.prepare('PRAGMA table_info(agents)').all()
      .map((row) => row.name);
    for (const [name, type] of [
      ['card_version', 'TEXT'],
      ['card_capabilities_json', 'TEXT'],
      ['card_issued_at', 'TEXT'],
      ['card_expires_at', 'TEXT'],
    ]) {
      if (!columns.includes(name)) {
        this.db.exec(`ALTER TABLE agents ADD COLUMN ${name} ${type};`);
      }
    }
  }

  close() {
    this.db.close();
  }

  #iso(ms = this.now()) {
    return new Date(ms).toISOString();
  }

  #principal(auth, roles) {
    const principal = auth ? this.authenticate(auth) : null;
    if (!principal || !principal.agentId || !principal.role) {
      throw new LedgerError('unauthenticated', 'missing or invalid auth token');
    }
    if (roles && !roles.includes(principal.role)) {
      throw new LedgerError(
        'forbidden_role',
        `role ${principal.role} cannot perform this operation`,
      );
    }
    return principal;
  }

  #tx(fn) {
    let lastErr;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          const result = fn();
          this.db.exec('COMMIT');
          return result;
        } catch (err) {
          try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
          throw err;
        }
      } catch (err) {
        lastErr = err;
        const busy = /database is locked|SQLITE_BUSY/i.test(String(err?.message || err));
        if (!busy) throw err;
        // Bounded busy retry on top of SQLite's own busy_timeout.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    throw lastErr;
  }

  #lastEventHash() {
    const row = this.db
      .prepare('SELECT event_hash FROM events ORDER BY ledger_seq DESC LIMIT 1')
      .get();
    return row ? row.event_hash : GENESIS_HASH;
  }

  static eventHash({ ledgerSeq, eventType, messageId, conversationId, actorAgent, data, prevHash, createdAt }) {
    return sha256Hex(canonicalJson({
      ledger_seq: ledgerSeq,
      event_type: eventType,
      message_id: messageId,
      conversation_id: conversationId,
      actor_agent: actorAgent,
      data,
      prev_hash: prevHash,
      created_at: createdAt,
    }));
  }

  #append(eventType, { messageId = null, conversationId = null, actorAgent = null, data }) {
    const createdAt = this.#iso();
    const prevHash = this.#lastEventHash();
    const seqRow = this.db
      .prepare('SELECT COALESCE(MAX(ledger_seq), 0) + 1 AS next FROM events')
      .get();
    const ledgerSeq = Number(seqRow.next);
    const eventHash = MessageLedger.eventHash({
      ledgerSeq, eventType, messageId, conversationId, actorAgent, data, prevHash, createdAt,
    });
    this.db
      .prepare(
        `INSERT INTO events (ledger_seq, event_type, message_id, conversation_id, actor_agent,
           data_json, prev_hash, event_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ledgerSeq, eventType, messageId, conversationId, actorAgent,
        JSON.stringify(data), prevHash, eventHash, createdAt);
    this.#apply(eventType, data);
    return ledgerSeq;
  }

  #apply(eventType, data) {
    switch (eventType) {
      case 'agent_registered':
        this.db
          .prepare(
            `INSERT INTO agents (agent_id, profile_id, status, last_seen_at,
               card_version, card_capabilities_json, card_issued_at, card_expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(agent_id) DO UPDATE SET
               profile_id = excluded.profile_id,
               last_seen_at = excluded.last_seen_at,
               card_version = excluded.card_version,
               card_capabilities_json = excluded.card_capabilities_json,
               card_issued_at = excluded.card_issued_at,
               card_expires_at = excluded.card_expires_at`,
          )
          .run(data.agentId, data.profileId, data.status || 'ready', data.at,
            data.cardVersion || null,
            data.capabilities ? JSON.stringify(data.capabilities) : null,
            data.cardIssuedAt || null, data.cardExpiresAt || null);
        break;
      case 'conversation_opened':
        this.db
          .prepare(
            'INSERT INTO conversations (id, mission_id, participants_json, state, seq_next, max_turns, deadline) VALUES (?, ?, ?, ?, 1, ?, ?)',
          )
          .run(data.id, data.missionId || null, JSON.stringify(data.participants),
            'open', data.maxTurns ?? null, data.deadline || null);
        break;
      case 'message_enqueued': {
        const m = data.message;
        this.db
          .prepare(
            `INSERT INTO messages (id, conversation_id, seq, from_agent, to_agent, performative, risk,
               payload_hash, payload_ref, payload_size, responde_a, state, attempts, next_attempt_at,
               deadline, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(m.id, m.conversationId, m.seq, m.fromAgent, m.toAgent, m.performative, m.risk,
            m.payloadHash, m.payloadRef || null, m.payloadSize, m.respondeA || null, m.state,
            m.attempts, m.nextAttemptAt || null, m.deadline || null, m.createdAt, m.updatedAt);
        this.db
          .prepare('UPDATE conversations SET seq_next = ? WHERE id = ?')
          .run(m.seq + 1, m.conversationId);
        break;
      }
      case 'message_state_changed': {
        this.db
          .prepare('UPDATE messages SET state = ?, attempts = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?')
          .run(data.toState, data.attempts, data.nextAttemptAt || null, data.at, data.messageId);
        if (data.baton) {
          this.db
            .prepare('UPDATE conversations SET turn_holder = ?, baton_message_id = ?, lease_expires_at = ? WHERE id = ?')
            .run(data.baton.turnHolder, data.baton.batonMessageId,
              data.baton.leaseExpiresAt, data.conversationId);
        }
        break;
      }
      case 'conversation_closed':
        this.db
          .prepare("UPDATE conversations SET state = 'closed', turn_holder = NULL, baton_message_id = NULL, lease_expires_at = NULL WHERE id = ?")
          .run(data.id);
        break;
      case 'config_recorded':
      case 'duplicate_suppressed':
      case 'message_quarantined':
      case 'ack_rejected':
      case 'expired_ack':
      case 'lease_expired_alert':
        break;
      default:
        throw new LedgerError('unknown_event', `unknown event type: ${eventType}`);
    }
  }

  registerAgent(auth, {
    agentId, profileId, cardVersion = '1.0', capabilities = [], cardTtlMs = AGENT_CARD_TTL_MS,
  }) {
    this.#principal(auth, ['bridge']);
    const existing = this.getAgent(agentId);
    if (existing && existing.profile_id !== profileId) {
      throw new LedgerError('profile_binding_conflict',
        `agent ${agentId} already bound to profile ${existing.profile_id}`);
    }
    const byProfile = this.db
      .prepare('SELECT agent_id FROM agents WHERE profile_id = ?').get(profileId);
    if (byProfile && byProfile.agent_id !== agentId) {
      throw new LedgerError('profile_binding_conflict',
        `profile ${profileId} already bound to agent ${byProfile.agent_id}`);
    }
    const issuedAtMs = this.now();
    return this.#tx(() => this.#append('agent_registered', {
      actorAgent: 'bridge',
      data: {
        agentId, profileId, status: 'ready', at: this.#iso(issuedAtMs),
        cardVersion, capabilities,
        cardIssuedAt: this.#iso(issuedAtMs),
        cardExpiresAt: this.#iso(issuedAtMs + cardTtlMs),
      },
    }));
  }

  openConversation(auth, { id, participants, missionId = null, maxTurns = null, deadline = null }) {
    this.#principal(auth, ['bridge']);
    if (this.getConversation(id)) {
      throw new LedgerError('conversation_exists', `conversation ${id} already exists`);
    }
    return this.#tx(() => this.#append('conversation_opened', {
      conversationId: id,
      actorAgent: 'bridge',
      data: { id, participants, missionId, maxTurns, deadline },
    }));
  }

  closeConversation(auth, id) {
    const principal = this.#principal(auth, ['bridge', 'agent']);
    const open = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND state NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})`,
      )
      .get(id, ...TERMINAL_STATES);
    if (open.n > 0) {
      throw new LedgerError('conversation_has_open_messages', `${open.n} non-terminal message(s)`);
    }
    return this.#tx(() => this.#append('conversation_closed', {
      conversationId: id, actorAgent: principal.agentId, data: { id },
    }));
  }

  getAgent(agentId) {
    return this.db.prepare('SELECT * FROM agents WHERE agent_id = ?').get(agentId) || null;
  }

  getAgentCard(agentId) {
    const agent = this.getAgent(agentId);
    if (!agent) return null;
    return {
      agentId: agent.agent_id,
      profileId: agent.profile_id,
      version: agent.card_version,
      capabilities: agent.card_capabilities_json
        ? JSON.parse(agent.card_capabilities_json) : [],
      issuedAt: agent.card_issued_at,
      expiresAt: agent.card_expires_at,
      expired: !agent.card_expires_at
        || Date.parse(agent.card_expires_at) <= this.now(),
    };
  }

  #requireFreshCard(agentId, role) {
    const card = this.getAgentCard(agentId);
    if (!card || card.expired) {
      throw new LedgerError('agent_card_expired',
        `${role} ${agentId} has no fresh Agent Card (TTL 15min); bridge must re-register/refresh`);
    }
    return card;
  }

  getConversation(id) {
    return this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) || null;
  }

  getMessage(id) {
    return this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) || null;
  }

  listMessages() {
    return this.db.prepare('SELECT * FROM messages ORDER BY created_at, conversation_id, seq').all();
  }

  // Registra a configuração efetiva (ex.: deadline do E2E) como evento
  // append-only antes da primeira mensagem, para auditoria reproduzível.
  recordConfig(auth, config) {
    const principal = this.#principal(auth, ['bridge']);
    return this.#tx(() => this.#append('config_recorded', {
      actorAgent: principal.agentId,
      data: { config, at: this.#iso() },
    }));
  }

  recordDuplicateSuppressed(token, id) {
    const sender = this.#principal(token);
    const existing = this.getMessage(id);
    if (!existing) throw new LedgerError('unknown_message', `mensagem desconhecida: ${id}`);
    if (sender.agentId !== existing.from_agent && sender.role !== 'bridge') {
      throw new LedgerError('actor_mismatch', 'ator nao e o remetente original');
    }
    return this.#tx(() => this.#append('duplicate_suppressed', {
      messageId: id, conversationId: existing.conversation_id,
      actorAgent: sender.agentId,
      data: { messageId: id, payloadHash: existing.payload_hash, at: this.#iso() },
    }));
  }

  listEvents(afterSeq = 0) {
    return this.db
      .prepare('SELECT * FROM events WHERE ledger_seq > ? ORDER BY ledger_seq')
      .all(afterSeq)
      .map((row) => ({ ...row, data: JSON.parse(row.data_json) }));
  }

  exportJsonl() {
    return this.listEvents()
      .map((e) => JSON.stringify({
        ledger_seq: e.ledger_seq,
        event_type: e.event_type,
        message_id: e.message_id,
        conversation_id: e.conversation_id,
        actor_agent: e.actor_agent,
        created_at: e.created_at,
        prev_hash: e.prev_hash,
        event_hash: e.event_hash,
        data: e.data,
      }))
      .join('\n');
  }

  verifyChain() {
    let prevHash = GENESIS_HASH;
    for (const event of this.listEvents()) {
      if (event.prev_hash !== prevHash) {
        return { ok: false, atSeq: event.ledger_seq, reason: 'prev_hash_mismatch' };
      }
      const expected = MessageLedger.eventHash({
        ledgerSeq: event.ledger_seq,
        eventType: event.event_type,
        messageId: event.message_id,
        conversationId: event.conversation_id,
        actorAgent: event.actor_agent,
        data: event.data,
        prevHash: event.prev_hash,
        createdAt: event.created_at,
      });
      if (expected !== event.event_hash) {
        return { ok: false, atSeq: event.ledger_seq, reason: 'event_hash_mismatch' };
      }
      prevHash = event.event_hash;
    }
    return { ok: true, headHash: prevHash };
  }

  snapshotProjections() {
    return {
      agents: this.db.prepare('SELECT * FROM agents ORDER BY agent_id').all(),
      conversations: this.db.prepare('SELECT * FROM conversations ORDER BY id').all(),
      messages: this.db.prepare('SELECT * FROM messages ORDER BY conversation_id, seq').all(),
    };
  }

  stateHash() {
    return sha256Hex(canonicalJson(this.snapshotProjections()));
  }

  rebuildProjections() {
    const events = this.listEvents();
    this.#tx(() => {
      this.db.exec('DELETE FROM messages; DELETE FROM conversations; DELETE FROM agents;');
      for (const event of events) this.#apply(event.event_type, event.data);
    });
    return { eventsReplayed: events.length, stateHash: this.stateHash() };
  }

  enqueue(auth, {
    id,
    conversationId,
    toAgent,
    performative = 'request',
    risk = 'T1',
    payload,
    payloadRef = null,
    respondeA = null,
    deadline = null,
    supersedes = null,
    approvalAuth = null,
  }) {
    if (!RISKS.includes(risk)) {
      throw new LedgerError('invalid_risk', `risk must be one of ${RISKS.join('/')}, got ${risk}`);
    }
    if (!PERFORMATIVES.includes(performative)) {
      throw new LedgerError('invalid_performative',
        `performative must be one of ${PERFORMATIVES.join('/')}, got ${performative}`);
    }
    const sender = this.#principal(auth, ['agent', 'leandro']);
    let t2AwaitingLeandro = false;
    if (risk === 'T2') {
      const approver = approvalAuth ? this.#principal(approvalAuth, ['leandro']) : null;
      t2AwaitingLeandro = sender.role !== 'leandro' && !approver;
    }
    const senderBinding = this.getAgent(sender.agentId);
    if (!senderBinding || senderBinding.profile_id !== sender.profileId) {
      throw new LedgerError('profile_mismatch',
        `sender ${sender.agentId} is not bound to profile ${sender.profileId}`);
    }
    if (!this.getAgent(toAgent)) {
      throw new LedgerError('unknown_agent', `recipient not registered: ${toAgent}`);
    }
    this.#requireFreshCard(sender.agentId, 'sender');
    this.#requireFreshCard(toAgent, 'recipient');
    const conversation = this.getConversation(conversationId);
    if (!conversation) throw new LedgerError('unknown_conversation', conversationId);
    if (conversation.state !== 'open') {
      throw new LedgerError('conversation_closed', conversationId);
    }
    if (deadline && Date.parse(deadline) <= this.now()) {
      throw new LedgerError('deadline_passed', `deadline ${deadline} already passed at enqueue`);
    }

    const canonicalPayload = canonicalJson(payload);
    const hash = sha256Hex(canonicalPayload);
    const envelope = {
      conversationId,
      fromAgent: sender.agentId,
      toAgent,
      performative,
      risk,
      payloadHash: hash,
      respondeA: respondeA || null,
      deadline: deadline || null,
    };

    const existing = this.getMessage(id);
    if (existing) {
      const sameEnvelope =
        existing.conversation_id === envelope.conversationId &&
        existing.from_agent === envelope.fromAgent &&
        existing.to_agent === envelope.toAgent &&
        existing.performative === envelope.performative &&
        existing.risk === envelope.risk &&
        existing.payload_hash === envelope.payloadHash &&
        (existing.responde_a || null) === envelope.respondeA &&
        (existing.deadline || null) === envelope.deadline;
      if (sameEnvelope) {
        this.#tx(() => this.#append('duplicate_suppressed', {
          messageId: id, conversationId, actorAgent: sender.agentId,
          data: { messageId: id, payloadHash: hash, at: this.#iso() },
        }));
        return { status: 'duplicate_suppressed', message: existing };
      }
      this.#tx(() => this.#append('message_quarantined', {
        messageId: id, conversationId, actorAgent: sender.agentId,
        data: {
          messageId: id,
          original: {
            conversationId: existing.conversation_id,
            fromAgent: existing.from_agent,
            toAgent: existing.to_agent,
            payloadHash: existing.payload_hash,
          },
          attempted: envelope,
          at: this.#iso(),
        },
      }));
      return { status: 'quarantined', message: existing };
    }

    return this.#tx(() => {
      const fresh = this.getConversation(conversationId);
      const seq = fresh.seq_next;
      if (fresh.max_turns != null && seq > fresh.max_turns) {
        throw new LedgerError('max_turns_exceeded',
          `conversation ${conversationId} turn budget spent`);
      }
      const at = this.#iso();
      const message = {
        id,
        conversationId,
        seq,
        fromAgent: sender.agentId,
        toAgent,
        performative,
        risk,
        payloadHash: hash,
        payloadRef,
        payloadSize: Buffer.byteLength(canonicalPayload, 'utf8'),
        respondeA,
        state: t2AwaitingLeandro ? 'input_required' : 'queued',
        attempts: 0,
        nextAttemptAt: null,
        deadline,
        createdAt: at,
        updatedAt: at,
      };
      this.#append('message_enqueued', {
        messageId: id, conversationId, actorAgent: sender.agentId, data: { message },
      });
      if (supersedes) {
        const old = this.getMessage(supersedes);
        if (old && ['queued', 'delivered_unacked'].includes(old.state)) {
          this.#appendState(old, 'superseded', {
            actorAgent: sender.agentId, reason: `superseded_by:${id}`,
          });
        }
      }
      const m = this.getMessage(id); return { status: m.state, message: m };
    });
  }

  #leaseExpiry(message) {
    const leaseEnd = this.now() + this.leaseMs;
    const deadlineMs = message.deadline ? Date.parse(message.deadline) : null;
    return this.#iso(deadlineMs ? Math.min(leaseEnd, deadlineMs) : leaseEnd);
  }

  #appendState(message, toState, {
    actorAgent = null, reason = null, attempts = message.attempts, nextAttemptAt = null,
  } = {}) {
    const at = this.#iso();
    let baton = null;
    if (toState === 'accepted' || toState === 'working') {
      baton = {
        turnHolder: message.to_agent,
        batonMessageId: message.id,
        leaseExpiresAt: this.#leaseExpiry(message),
      };
    } else if (toState === 'input_required') {
      // Turn returns to the sender, who owes the missing input.
      baton = {
        turnHolder: message.from_agent,
        batonMessageId: message.id,
        leaseExpiresAt: this.#leaseExpiry(message),
      };
    } else if (TERMINAL_STATES.includes(toState)) {
      const conversation = this.getConversation(message.conversation_id);
      if (conversation && conversation.baton_message_id === message.id) {
        baton = { turnHolder: null, batonMessageId: null, leaseExpiresAt: null };
      }
    }
    return this.#append('message_state_changed', {
      messageId: message.id,
      conversationId: message.conversation_id,
      actorAgent,
      data: {
        messageId: message.id,
        conversationId: message.conversation_id,
        fromState: message.state,
        toState,
        attempts,
        nextAttemptAt,
        reason,
        baton,
        at,
      },
    });
  }

  transition(auth, id, toState, { ackHash: providedAckHash, observedProfileId, reason } = {}) {
    const principal = this.#principal(auth, ['bridge', 'agent', 'leandro']);
    const message = this.getMessage(id);
    if (!message) throw new LedgerError('unknown_message', id);
    if (message.risk === 'T2' && message.state === 'input_required' && principal.role !== 'leandro') {
      throw new LedgerError('t2_awaiting_leandro', 'T2 input_required so sai com aprovacao autenticada de Leandro');
    }
    if (!TRANSITIONS[message.state]?.includes(toState)) {
      throw new LedgerError('invalid_transition',
        `${message.state} -> ${toState} is not a legal transition`);
    }

    const pastDeadline = message.deadline && Date.parse(message.deadline) <= this.now();

    // Semantic ack first: a late ack is recorded as expired_ack and the
    // message expires; it never advances as if it were on time.
    if (RECIPIENT_STATES.has(toState)) {
      try {
        if (principal.role !== 'agent' || principal.agentId !== message.to_agent) {
          throw new LedgerError('ack_wrong_actor',
            `ack from ${principal.agentId} (${principal.role}), expected recipient ${message.to_agent}`);
        }
        const binding = this.getAgent(principal.agentId);
        if (!binding || binding.profile_id !== principal.profileId) {
          throw new LedgerError('profile_mismatch',
            `recipient ${principal.agentId} is not bound to profile ${principal.profileId}`);
        }
        this.#requireFreshCard(principal.agentId, 'recipient');
        const expected = ackHash({
          id,
          payloadHash: message.payload_hash,
          performative: toState,
          fromAgent: message.from_agent,
          toAgent: message.to_agent,
        });
        if (!providedAckHash || providedAckHash !== expected) {
          throw new LedgerError('ack_hash_mismatch',
            'ack must carry SHA-256(msg_id|hash_payload|performative|de_agent|para_agent) computed by the recipient');
        }
      } catch (err) {
        this.#tx(() => this.#append('ack_rejected', {
          messageId: id, conversationId: message.conversation_id,
          actorAgent: principal.agentId,
          data: { messageId: id, toState, code: err.code, at: this.#iso() },
        }));
        throw err;
      }
      if (pastDeadline && ['delivered_unacked', 'uncertain'].includes(message.state)) {
        this.#tx(() => {
          this.#append('expired_ack', {
            messageId: id, conversationId: message.conversation_id,
            actorAgent: principal.agentId,
            data: { messageId: id, toState, deadline: message.deadline, at: this.#iso() },
          });
          this.#appendState(message, 'expired', {
            actorAgent: 'bridge', reason: 'expired_ack',
          });
        });
        throw new LedgerError('expired_ack',
          `ack for ${id} arrived after deadline ${message.deadline}`);
      }
    }

    if (toState === 'dispatching') {
      if (principal.role !== 'bridge') {
        throw new LedgerError('forbidden_role', 'only the bridge dispatches');
      }
      if (pastDeadline) {
        this.#tx(() => this.#appendState(message, 'expired', {
          actorAgent: 'bridge', reason: 'deadline_at_dispatch',
        }));
        throw new LedgerError('deadline_passed', `message ${id} expired before dispatch`);
      }
      if (message.next_attempt_at && Date.parse(message.next_attempt_at) > this.now()) {
        throw new LedgerError('retry_backoff',
          `retry of ${id} not before ${message.next_attempt_at}`);
      }
      if (!observedProfileId) {
        throw new LedgerError('observed_profile_required',
          'dispatch requires the observed recipient profile; absence fails closed');
      }
      this.#requireFreshCard(message.to_agent, 'recipient');
      const recipient = this.getAgent(message.to_agent);
      if (recipient && observedProfileId !== recipient.profile_id) {
        return this.#tx(() => {
          this.#appendState(message, 'failed_closed', {
            actorAgent: 'bridge', reason: `observed_profile_mismatch:${observedProfileId}`,
          });
          return { status: 'failed_closed', message: this.getMessage(id) };
        });
      }
      const conflict = this.db
        .prepare(
          `SELECT id FROM messages WHERE conversation_id = ? AND id != ? AND state IN (${[...IN_FLIGHT].map(() => '?').join(',')}) LIMIT 1`,
        )
        .get(message.conversation_id, id, ...IN_FLIGHT);
      if (conflict) {
        throw new LedgerError('in_flight_conflict',
          `conversation ${message.conversation_id} already has in-flight message ${conflict.id}`);
      }
    }

    if (toState === 'delivered_unacked' && principal.role !== 'bridge') {
      throw new LedgerError('forbidden_role', 'only the bridge marks transport delivery');
    }

    if (toState === 'cancelled') {
      const preAck = ['queued', 'dispatching', 'delivered_unacked'].includes(message.state);
      if (preAck && principal.agentId !== message.from_agent) {
        throw new LedgerError('cancel_wrong_actor', 'pre-ack cancellation is the sender\'s');
      }
      if (!preAck && principal.agentId !== message.to_agent) {
        throw new LedgerError('cancel_requires_recipient',
          'post-ack cancellation must be accepted by the recipient');
      }
    }

    return this.#tx(() => {
      this.#appendState(message, toState, { actorAgent: principal.agentId, reason });
      return { status: toState, message: this.getMessage(id) };
    });
  }

  dispatch(auth, id, opts = {}) {
    return this.transition(auth, id, 'dispatching', opts);
  }

  markDeliveredUnacked(auth, id) {
    return this.transition(auth, id, 'delivered_unacked');
  }

  reconcile(auth, id, observation) {
    this.#principal(auth, ['bridge']);
    const message = this.getMessage(id);
    if (!message) throw new LedgerError('unknown_message', id);
    if (!['uncertain', 'dispatching', 'delivered_unacked'].includes(message.state)) {
      throw new LedgerError('not_reconcilable', `state ${message.state} needs no reconciliation`);
    }
    return this.#tx(() => {
      let current = message;
      if (current.state !== 'uncertain') {
        this.#appendState(current, 'uncertain', {
          actorAgent: 'bridge', reason: 'reconcile_start',
        });
        current = this.getMessage(id);
      }
      if (observation === 'found_in_pane') {
        this.#appendState(current, 'delivered_unacked', {
          actorAgent: 'bridge', reason: 'reconciled_found',
        });
      } else if (observation === 'not_found') {
        const attempts = current.attempts + 1;
        if (attempts >= this.maxAttempts) {
          this.#appendState(current, 'failed_closed', {
            actorAgent: 'bridge', reason: 'attempts_exhausted', attempts,
          });
        } else {
          const backoffMs = this.backoffScheduleMs[
            Math.min(attempts - 1, this.backoffScheduleMs.length - 1)
          ];
          this.#appendState(current, 'queued', {
            actorAgent: 'bridge',
            reason: 'reconciled_not_found',
            attempts,
            nextAttemptAt: this.#iso(this.now() + backoffMs),
          });
        }
      } else if (observation === 'ambiguous') {
        // Stay uncertain. Fail closed until disambiguated.
      } else {
        throw new LedgerError('unknown_observation', observation);
      }
      return { status: this.getMessage(id).state, message: this.getMessage(id) };
    });
  }

  // Deadline/lease sweep. Pre-ack messages expire at their deadline.
  // Post-ack, the baton lease (distinct from the deadline) expiring marks
  // uncertain and alerts; it never transfers the turn by itself.
  sweepDeadlines(auth, nowMs = this.now()) {
    this.#principal(auth, ['bridge']);
    const nowIso = this.#iso(nowMs);
    const results = [];
    const preAckDue = this.db
      .prepare(
        `SELECT * FROM messages WHERE deadline IS NOT NULL AND deadline <= ?
           AND state IN ('queued','dispatching','delivered_unacked')`,
      )
      .all(nowIso);
    for (const message of preAckDue) {
      this.#tx(() => this.#appendState(message, 'expired', {
        actorAgent: 'bridge', reason: 'deadline',
      }));
      results.push({ id: message.id, toState: 'expired' });
    }
    const leaseDue = this.db
      .prepare(
        `SELECT m.* FROM messages m
           JOIN conversations c ON c.baton_message_id = m.id
          WHERE c.lease_expires_at IS NOT NULL AND c.lease_expires_at <= ?
            AND m.state IN ('accepted','working','input_required')`,
      )
      .all(nowIso);
    for (const message of leaseDue) {
      this.#tx(() => {
        this.#append('lease_expired_alert', {
          messageId: message.id, conversationId: message.conversation_id,
          actorAgent: 'bridge',
          data: { messageId: message.id, at: nowIso },
        });
        this.#appendState(message, 'uncertain', {
          actorAgent: 'bridge', reason: 'lease_expired',
        });
      });
      results.push({ id: message.id, toState: 'uncertain' });
    }
    return results;
  }
}
