// MCF message ledger v0.1 — prototype, not wired into the live bridge.
//
// Design (Emily/Atlas/Mestre round 3, 2026-12-20):
// - `events` (append-only) is the source of truth; agents/conversations/
//   messages are rebuildable projections.
// - One message in flight per conversation; conversations run in parallel.
// - Identity is the bridge binding agent<->profile; body text never
//   authenticates a sender.
// - DOM bubble = transport only (`delivered_unacked`); proof is the
//   recipient's semantic ack carrying id + payload hash.
// - Timeout/ambiguity => `uncertain` (reconciliation), never a blind resend.
// - Same id + different payload hash => quarantine (original untouched).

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

// Legal transitions. `cancelled` has extra actor rules enforced in
// transition(): pre-ack only the sender cancels; post-ack only the
// recipient can accept a cancellation.
export const TRANSITIONS = Object.freeze({
  queued: ['dispatching', 'cancelled', 'expired', 'superseded', 'failed_closed'],
  dispatching: ['delivered_unacked', 'uncertain', 'cancelled', 'expired', 'failed_closed'],
  delivered_unacked: ['accepted', 'refused', 'uncertain', 'cancelled', 'expired', 'superseded', 'failed_closed'],
  accepted: ['working', 'completed', 'refused', 'input_required', 'uncertain', 'cancelled'],
  working: ['completed', 'refused', 'input_required', 'uncertain', 'cancelled'],
  input_required: ['working', 'completed', 'cancelled', 'uncertain'],
  uncertain: ['queued', 'delivered_unacked', 'accepted', 'failed_closed', 'expired'],
  completed: [],
  refused: [],
  expired: [],
  cancelled: [],
  superseded: [],
  failed_closed: [],
});

// States that occupy the conversation's single in-flight slot.
const IN_FLIGHT = new Set([
  'dispatching',
  'delivered_unacked',
  'accepted',
  'working',
  'input_required',
  'uncertain',
]);

// Recipient-only semantic responses; these require the ack hash.
const RECIPIENT_STATES = new Set([
  'accepted',
  'working',
  'completed',
  'refused',
  'input_required',
]);

const VOLATILE_KEYS = new Set([
  'ts',
  'timestamp',
  'receivedAt',
  'received_at',
  'attempt',
  'attempts',
  'paneId',
  'pane_id',
  'leaseExpiresAt',
  'lease_expires_at',
]);

export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.has(key)) continue;
      if (value[key] === undefined) continue;
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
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

export function ackHash({ id, payloadHash: hash, performative }) {
  return sha256Hex(canonicalJson({ id, payload_hash: hash, performative }));
}

export class LedgerError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  ledger_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  message_id TEXT,
  conversation_id TEXT,
  actor_agent TEXT,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  agent_id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'ready',
  last_seen_at TEXT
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
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  responde_a TEXT,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  deadline TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (conversation_id, seq)
);
`;

export class MessageLedger {
  constructor({ dbPath = ':memory:', now = () => Date.now() } = {}) {
    this.db = new DatabaseSync(dbPath);
    this.now = now;
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = FULL;');
    }
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  #iso(ms = this.now()) {
    return new Date(ms).toISOString();
  }

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // Append an event and apply it to the projections, atomically.
  #append(eventType, { messageId = null, conversationId = null, actorAgent = null, data }) {
    const createdAt = this.#iso();
    const info = this.db
      .prepare(
        'INSERT INTO events (event_type, message_id, conversation_id, actor_agent, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(eventType, messageId, conversationId, actorAgent, JSON.stringify(data), createdAt);
    this.#apply(eventType, data);
    return Number(info.lastInsertRowid);
  }

  // Projection reducer. Also used verbatim by rebuildProjections(), which
  // is what makes "events are the source of truth" testable.
  #apply(eventType, data) {
    switch (eventType) {
      case 'agent_registered':
        this.db
          .prepare(
            'INSERT INTO agents (agent_id, profile_id, status, last_seen_at) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET profile_id = excluded.profile_id, last_seen_at = excluded.last_seen_at',
          )
          .run(data.agentId, data.profileId, data.status || 'ready', data.at);
        break;
      case 'conversation_opened':
        this.db
          .prepare(
            'INSERT INTO conversations (id, mission_id, participants_json, state, seq_next, max_turns, deadline) VALUES (?, ?, ?, ?, 1, ?, ?)',
          )
          .run(
            data.id,
            data.missionId || null,
            JSON.stringify(data.participants),
            'open',
            data.maxTurns ?? null,
            data.deadline || null,
          );
        break;
      case 'message_enqueued': {
        const m = data.message;
        this.db
          .prepare(
            `INSERT INTO messages (id, conversation_id, seq, from_agent, to_agent, performative, risk,
               payload_json, payload_hash, responde_a, state, attempts, deadline, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            m.id, m.conversationId, m.seq, m.fromAgent, m.toAgent, m.performative, m.risk,
            JSON.stringify(m.payload), m.payloadHash, m.respondeA || null, m.state,
            m.attempts, m.deadline || null, m.createdAt, m.updatedAt,
          );
        this.db
          .prepare('UPDATE conversations SET seq_next = ? WHERE id = ?')
          .run(m.seq + 1, m.conversationId);
        break;
      }
      case 'message_state_changed': {
        this.db
          .prepare('UPDATE messages SET state = ?, attempts = ?, updated_at = ? WHERE id = ?')
          .run(data.toState, data.attempts, data.at, data.messageId);
        if (data.baton) {
          this.db
            .prepare('UPDATE conversations SET turn_holder = ?, baton_message_id = ?, lease_expires_at = ? WHERE id = ?')
            .run(data.baton.turnHolder, data.baton.batonMessageId, data.baton.leaseExpiresAt, data.conversationId);
        }
        break;
      }
      case 'conversation_closed':
        this.db
          .prepare("UPDATE conversations SET state = 'closed', turn_holder = NULL, baton_message_id = NULL, lease_expires_at = NULL WHERE id = ?")
          .run(data.id);
        break;
      // Audit-only events: recorded, no projection change.
      case 'duplicate_suppressed':
      case 'message_quarantined':
      case 'ack_rejected':
      case 'lease_expired_alert':
        break;
      default:
        throw new LedgerError('unknown_event', `unknown event type: ${eventType}`);
    }
  }

  registerAgent({ agentId, profileId }) {
    const existing = this.getAgent(agentId);
    if (existing && existing.profile_id !== profileId) {
      throw new LedgerError(
        'profile_binding_conflict',
        `agent ${agentId} already bound to profile ${existing.profile_id}`,
      );
    }
    const byProfile = this.db
      .prepare('SELECT agent_id FROM agents WHERE profile_id = ?')
      .get(profileId);
    if (byProfile && byProfile.agent_id !== agentId) {
      throw new LedgerError(
        'profile_binding_conflict',
        `profile ${profileId} already bound to agent ${byProfile.agent_id}`,
      );
    }
    return this.#tx(() =>
      this.#append('agent_registered', {
        actorAgent: agentId,
        data: { agentId, profileId, status: 'ready', at: this.#iso() },
      }),
    );
  }

  openConversation({ id, participants, missionId = null, maxTurns = null, deadline = null }) {
    if (this.getConversation(id)) {
      throw new LedgerError('conversation_exists', `conversation ${id} already exists`);
    }
    return this.#tx(() =>
      this.#append('conversation_opened', {
        conversationId: id,
        data: { id, participants, missionId, maxTurns, deadline },
      }),
    );
  }

  closeConversation(id, { actorAgent } = {}) {
    const open = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND state NOT IN (${TERMINAL_STATES.map(() => '?').join(',')})`,
      )
      .get(id, ...TERMINAL_STATES);
    if (open.n > 0) {
      throw new LedgerError('conversation_has_open_messages', `${open.n} non-terminal message(s)`);
    }
    return this.#tx(() =>
      this.#append('conversation_closed', { conversationId: id, actorAgent, data: { id } }),
    );
  }

  getAgent(agentId) {
    return this.db.prepare('SELECT * FROM agents WHERE agent_id = ?').get(agentId) || null;
  }

  getConversation(id) {
    return this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) || null;
  }

  getMessage(id) {
    return this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) || null;
  }

  listEvents(afterSeq = 0) {
    return this.db
      .prepare('SELECT * FROM events WHERE ledger_seq > ? ORDER BY ledger_seq')
      .all(afterSeq)
      .map((row) => ({ ...row, data: JSON.parse(row.data_json) }));
  }

  exportJsonl() {
    return this.listEvents()
      .map((e) =>
        JSON.stringify({
          ledger_seq: e.ledger_seq,
          event_type: e.event_type,
          message_id: e.message_id,
          conversation_id: e.conversation_id,
          actor_agent: e.actor_agent,
          created_at: e.created_at,
          data: e.data,
        }),
      )
      .join('\n');
  }

  #requireBinding(agentId, profileId, role) {
    const agent = this.getAgent(agentId);
    if (!agent) throw new LedgerError('unknown_agent', `${role} agent not registered: ${agentId}`);
    if (agent.profile_id !== profileId) {
      throw new LedgerError(
        'profile_mismatch',
        `${role} ${agentId} bound to profile ${agent.profile_id}, got ${profileId}`,
      );
    }
    return agent;
  }

  enqueue({
    id,
    conversationId,
    fromAgent,
    fromProfileId,
    toAgent,
    toProfileId,
    performative = 'request',
    risk = 'T1',
    payload,
    respondeA = null,
    deadline = null,
    supersedes = null,
    authorizedBy = null,
  }) {
    if (risk === 'T2' && authorizedBy !== 'leandro_direct') {
      throw new LedgerError('t2_requires_leandro', 'T2 requires direct authorization from Leandro');
    }
    this.#requireBinding(fromAgent, fromProfileId, 'sender');
    this.#requireBinding(toAgent, toProfileId, 'recipient');
    const conversation = this.getConversation(conversationId);
    if (!conversation) throw new LedgerError('unknown_conversation', conversationId);
    if (conversation.state !== 'open') {
      throw new LedgerError('conversation_closed', conversationId);
    }

    const hash = payloadHash(payload);
    const existing = this.getMessage(id);
    if (existing) {
      if (existing.payload_hash === hash) {
        this.#tx(() =>
          this.#append('duplicate_suppressed', {
            messageId: id,
            conversationId,
            actorAgent: fromAgent,
            data: { messageId: id, payloadHash: hash, at: this.#iso() },
          }),
        );
        return { status: 'duplicate_suppressed', message: existing };
      }
      this.#tx(() =>
        this.#append('message_quarantined', {
          messageId: id,
          conversationId,
          actorAgent: fromAgent,
          data: {
            messageId: id,
            originalHash: existing.payload_hash,
            attemptedHash: hash,
            at: this.#iso(),
          },
        }),
      );
      return { status: 'quarantined', message: existing };
    }

    return this.#tx(() => {
      const fresh = this.getConversation(conversationId);
      const seq = fresh.seq_next;
      if (fresh.max_turns != null && seq > fresh.max_turns) {
        throw new LedgerError('max_turns_exceeded', `conversation ${conversationId} turn budget spent`);
      }
      const at = this.#iso();
      const message = {
        id,
        conversationId,
        seq,
        fromAgent,
        toAgent,
        performative,
        risk,
        payload: canonicalize(payload),
        payloadHash: hash,
        respondeA,
        state: 'queued',
        attempts: 0,
        deadline,
        createdAt: at,
        updatedAt: at,
      };
      this.#append('message_enqueued', {
        messageId: id,
        conversationId,
        actorAgent: fromAgent,
        data: { message },
      });
      if (supersedes) {
        const old = this.getMessage(supersedes);
        if (old && ['queued', 'delivered_unacked'].includes(old.state)) {
          this.#appendState(old, 'superseded', { actorAgent: fromAgent, reason: `superseded_by:${id}` });
        }
      }
      return { status: 'queued', message: this.getMessage(id) };
    });
  }

  #appendState(message, toState, { actorAgent = null, reason = null, attempts = message.attempts } = {}) {
    const at = this.#iso();
    let baton = null;
    if (toState === 'accepted') {
      // Baton: recipient of the latest accepted pending message holds the
      // turn, with a visible lease (the message deadline).
      baton = { turnHolder: message.to_agent, batonMessageId: message.id, leaseExpiresAt: message.deadline || null };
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
        reason,
        baton,
        at,
      },
    });
  }

  transition(id, toState, { actorAgent, actorProfileId, ackHash: providedAckHash, observedProfileId, reason } = {}) {
    const message = this.getMessage(id);
    if (!message) throw new LedgerError('unknown_message', id);
    if (!TRANSITIONS[message.state]?.includes(toState)) {
      throw new LedgerError(
        'invalid_transition',
        `${message.state} -> ${toState} is not a legal transition`,
      );
    }

    // Dispatch addressing check: the pane/profile actually observed must be
    // the recipient's binding, otherwise fail closed instead of delivering
    // to the wrong identity.
    if (toState === 'dispatching') {
      const recipient = this.getAgent(message.to_agent);
      if (observedProfileId && recipient && observedProfileId !== recipient.profile_id) {
        return this.#tx(() => {
          this.#appendState(message, 'failed_closed', {
            actorAgent: actorAgent || 'bridge',
            reason: `observed_profile_mismatch:${observedProfileId}`,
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
        throw new LedgerError(
          'in_flight_conflict',
          `conversation ${message.conversation_id} already has in-flight message ${conflict.id}`,
        );
      }
    }

    if (RECIPIENT_STATES.has(toState)) {
      // Semantic ack: only the bound recipient, carrying id+payload hash.
      try {
        if (actorAgent !== message.to_agent) {
          throw new LedgerError('ack_wrong_actor', `ack from ${actorAgent}, expected ${message.to_agent}`);
        }
        this.#requireBinding(actorAgent, actorProfileId, 'recipient');
        const expected = ackHash({
          id,
          payloadHash: message.payload_hash,
          performative: toState,
        });
        if (providedAckHash !== expected) {
          throw new LedgerError('ack_hash_mismatch', 'ack hash does not match id+payload_hash+performative');
        }
      } catch (err) {
        // A forged/wrong ack is audited and rejected; it must not kill or
        // advance the legitimate message.
        this.#tx(() =>
          this.#append('ack_rejected', {
            messageId: id,
            conversationId: message.conversation_id,
            actorAgent,
            data: { messageId: id, toState, code: err.code, at: this.#iso() },
          }),
        );
        throw err;
      }
    }

    if (toState === 'cancelled') {
      const preAck = ['queued', 'dispatching', 'delivered_unacked'].includes(message.state);
      if (preAck && actorAgent !== message.from_agent) {
        throw new LedgerError('cancel_wrong_actor', 'pre-ack cancellation is the sender\'s');
      }
      if (!preAck && actorAgent !== message.to_agent) {
        throw new LedgerError(
          'cancel_requires_recipient',
          'post-ack cancellation must be accepted by the recipient',
        );
      }
    }

    return this.#tx(() => {
      this.#appendState(message, toState, { actorAgent, reason });
      return { status: toState, message: this.getMessage(id) };
    });
  }

  // Convenience wrappers naming the transport/semantic steps explicitly.
  dispatch(id, opts = {}) {
    return this.transition(id, 'dispatching', { actorAgent: 'bridge', ...opts });
  }

  markDeliveredUnacked(id) {
    return this.transition(id, 'delivered_unacked', { actorAgent: 'bridge' });
  }

  ack(id, performative, { actorAgent, actorProfileId }) {
    const message = this.getMessage(id);
    if (!message) throw new LedgerError('unknown_message', id);
    return this.transition(id, performative, {
      actorAgent,
      actorProfileId,
      ackHash: ackHash({ id, payloadHash: message.payload_hash, performative }),
    });
  }

  // Reconciliation after timeout/restart. Observation comes from inspecting
  // the recipient pane history for this id/hash — never from guessing.
  reconcile(id, observation, { actorAgent = 'bridge' } = {}) {
    const message = this.getMessage(id);
    if (!message) throw new LedgerError('unknown_message', id);
    if (!['uncertain', 'dispatching', 'delivered_unacked'].includes(message.state)) {
      throw new LedgerError('not_reconcilable', `state ${message.state} needs no reconciliation`);
    }
    return this.#tx(() => {
      let current = message;
      if (current.state !== 'uncertain') {
        this.#appendState(current, 'uncertain', { actorAgent, reason: 'reconcile_start' });
        current = this.getMessage(id);
      }
      if (observation === 'found_in_pane') {
        this.#appendState(current, 'delivered_unacked', { actorAgent, reason: 'reconciled_found' });
      } else if (observation === 'not_found') {
        // Same id, attempt counted: a requeue, not a new message.
        this.#appendState(current, 'queued', {
          actorAgent,
          reason: 'reconciled_not_found',
          attempts: current.attempts + 1,
        });
      } else if (observation === 'ambiguous') {
        // Stay uncertain. Fail closed until a human/agent disambiguates.
      } else {
        throw new LedgerError('unknown_observation', observation);
      }
      return { status: this.getMessage(id).state, message: this.getMessage(id) };
    });
  }

  // Deadline sweep. Pre-ack messages expire; post-ack lease expiry does NOT
  // transfer the turn by itself — it marks uncertain and alerts (D3).
  sweepDeadlines(nowMs = this.now()) {
    const nowIso = this.#iso(nowMs);
    const due = this.db
      .prepare(
        `SELECT * FROM messages WHERE deadline IS NOT NULL AND deadline <= ? AND state IN ('queued','dispatching','delivered_unacked','accepted','working','input_required')`,
      )
      .all(nowIso);
    const results = [];
    for (const message of due) {
      const preAck = ['queued', 'dispatching', 'delivered_unacked'].includes(message.state);
      this.#tx(() => {
        if (preAck) {
          this.#appendState(message, 'expired', { actorAgent: 'bridge', reason: 'deadline' });
        } else {
          this.#append('lease_expired_alert', {
            messageId: message.id,
            conversationId: message.conversation_id,
            actorAgent: 'bridge',
            data: { messageId: message.id, deadline: message.deadline, at: nowIso },
          });
          this.#appendState(message, 'uncertain', { actorAgent: 'bridge', reason: 'lease_expired' });
        }
      });
      results.push({ id: message.id, toState: preAck ? 'expired' : 'uncertain' });
    }
    return results;
  }

  // Drop every projection and rebuild solely from the append-only events.
  rebuildProjections() {
    const events = this.listEvents();
    this.#tx(() => {
      this.db.exec('DELETE FROM messages; DELETE FROM conversations; DELETE FROM agents;');
      for (const event of events) this.#apply(event.event_type, event.data);
    });
    return { eventsReplayed: events.length };
  }

  snapshotProjections() {
    return {
      agents: this.db.prepare('SELECT * FROM agents ORDER BY agent_id').all(),
      conversations: this.db.prepare('SELECT * FROM conversations ORDER BY id').all(),
      messages: this.db.prepare('SELECT * FROM messages ORDER BY conversation_id, seq').all(),
    };
  }
}
