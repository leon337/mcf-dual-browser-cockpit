import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const AGENT_IDENTITY_SCHEMA = 'mcf-agent-identity/v1';
export const MISSION_ENVELOPE_SCHEMA = 'mcf-mission-envelope/v1';
export const AGENT_RECEIPT_SCHEMA = 'mcf-agent-receipt/v1';

function loadManifest(relativePath) {
  const url = new URL(relativePath, import.meta.url);
  const parsed = JSON.parse(readFileSync(url, 'utf8'));
  if (parsed?.schema !== 'mcf-agent-identity-manifest/v1') {
    throw new Error('invalid_agent_identity_manifest');
  }
  return Object.freeze(parsed);
}

const EMILY = loadManifest('../../agents/emily.json');
const SOFIA = loadManifest('../../agents/sofia.json');
const PATRICIA = loadManifest('../../agents/patricia.json');
const RAFAEL = loadManifest('../../agents/rafael.json');
const RENATO = loadManifest('../../agents/renato.json');
const EDUARDO = loadManifest('../../agents/eduardo.json');
// Representação digital do Leandro (missão MCF #668): manifesto carregado no
// registro, mas fora dos bindings chat/workspace — ela não ocupa pane de agente
// e não substitui a autoridade final do Leandro Carlos humano.
const LEANDRO = loadManifest('../../agents/leandro.json');

const AGENT_MANIFESTS = Object.freeze([
  EMILY, SOFIA, PATRICIA, RAFAEL, RENATO, EDUARDO, LEANDRO,
]);

export function agentManifestForId(agentId) {
  const needle = normalizeAgentKey(agentId);
  const manifest = AGENT_MANIFESTS.find(
    candidate => normalizeAgentKey(candidate.agentId) === needle
      || normalizeAgentKey(candidate.canonicalName) === needle,
  );
  if (!manifest) throw new Error('unknown_canonical_agent');
  return manifest;
}

export function representationManifest() {
  return LEANDRO;
}

// Digest ao vivo do contrato (missão MCF #668): calcula o sha256 do arquivo do
// contrato no momento da verificação e compara com o digest registrado no
// manifesto. Qualquer divergência — digest ausente/inválido, arquivo ilegível
// ou conteúdo alterado — falha fechado (fail-closed), nunca "passa" por omissão.
export function verifyLiveContractDigest(binding, { readContract } = {}) {
  const expected = String(binding?.contractDigest || '');
  if (!binding?.sourcePolicy?.liveDigestRequired
      || !binding?.sourcePolicy?.failClosedOnMismatch
      || !/^[a-f0-9]{64}$/.test(expected)
      || !binding?.contractRef) {
    throw new Error('contract_digest_mismatch');
  }
  let content;
  try {
    content = readContract
      ? readContract(binding)
      : readFileSync(new URL('../../' + binding.contractRef, import.meta.url));
  } catch {
    throw new Error('contract_digest_mismatch');
  }
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const liveDigest = createHash('sha256').update(bytes).digest('hex');
  if (liveDigest !== expected) throw new Error('contract_digest_mismatch');
  return Object.freeze({
    ...binding,
    contractDigest: liveDigest,
    liveDigestVerified: true,
  });
}

// Binding de painel da representação (missão MCF #668): só vincula pelo
// profileId real de um painel cujo agentId seja o da representação. Label de
// painel nunca prova identidade. Sem painel real, o estado honesto é
// pending_panel — pane não se inventa.
export function bindRepresentationPane(binding, panes) {
  const needle = normalizeAgentKey(binding?.agentId);
  const match = (Array.isArray(panes) ? panes : []).find(pane => pane?.profileId
    && normalizeAgentKey(pane.agentId ?? pane.agent) === needle);
  if (!match) {
    return Object.freeze({
      status: 'pending_panel',
      profileId: null,
      mechanism: 'profileId',
    });
  }
  return Object.freeze({
    status: 'bound',
    profileId: String(match.profileId),
    mechanism: 'profileId',
  });
}

export const DEFAULT_AGENT_PROFILE = 'audit-architecture';

const AGENT_PROFILES = Object.freeze({
  'audit-architecture': Object.freeze({
    chat: EMILY,
    workspace: SOFIA,
  }),
  'debug-engineering': Object.freeze({
    chat: PATRICIA,
    workspace: RAFAEL,
  }),
  'backend-quality': Object.freeze({
    chat: RENATO,
    workspace: EDUARDO,
  }),
});

export function agentBindingsForProfile(profile = DEFAULT_AGENT_PROFILE) {
  const bindings = AGENT_PROFILES[String(profile || '')];
  if (!bindings) throw new Error('unknown_agent_profile');
  return bindings;
}

const AGENT_PROFILE_MISSION_IDS = Object.freeze({
  'audit-architecture': 'MCF-DUAL-AGENT-IDENTITY-001',
  'debug-engineering': 'MCF-DUAL-BROWSER-TEAM-EXPANSION-003',
  'backend-quality': 'MCF-DUAL-BROWSER-TEAM3-BACKEND-QUALITY-001',
});

export function agentMissionIdForProfile(profile = DEFAULT_AGENT_PROFILE) {
  const missionId = AGENT_PROFILE_MISSION_IDS[String(profile || '')];
  if (!missionId) throw new Error('unknown_agent_profile');
  return missionId;
}

const BINDINGS = agentBindingsForProfile();

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map(key => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

export function stableSha256(value) {
  const encoded = JSON.stringify(canonicalize(value));
  return createHash('sha256').update(encoded).digest('hex');
}

function normalizeAgentKey(value) {
  return String(value || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function agentBindingForPane(pane, bindings = BINDINGS) {
  const binding = bindings?.[pane];
  if (!binding) throw new Error('unknown_agent_pane');
  return binding;
}

export function paneForAgent(agent, bindings = BINDINGS) {
  let needle = normalizeAgentKey(agent);
  if (needle === 'emilly') needle = 'emily';
  if (needle === 'sophia') needle = 'sofia';
  for (const [pane, binding] of Object.entries(bindings || {})) {
    if (normalizeAgentKey(binding?.agentId) === needle
        || normalizeAgentKey(binding?.canonicalName) === needle) {
      return pane;
    }
  }
  throw new Error('unknown_canonical_agent');
}

export function validateCanonicalAgent(binding, canonical) {
  const digest = String(canonical?.contractDigest || '');
  const valid = canonical
    && canonical.agentId === binding.agentId
    && canonical.role === binding.role
    && canonical.contractRef === binding.contractRef
    && /^[a-f0-9]{64}$/.test(digest);
  if (!valid) throw new Error('canonical_agent_mismatch');
  return Object.freeze({
    ...binding,
    contractDigest: digest,
  });
}

export function buildIdentityBootstrap({ binding, session }) {
  if (!binding?.agentId || !session?.sessionId || !session?.traceId || !session?.bootstrap) {
    throw new Error('invalid_identity_bootstrap_input');
  }
  if (session.agentId !== binding.agentId
      || session.role !== binding.role
      || session.contractRef !== binding.contractRef
      || !/^[a-f0-9]{64}$/.test(String(session.contractDigest || ''))) {
    throw new Error('identity_session_mismatch');
  }
  return [
    '[MCF PANE AGENT IDENTITY]',
    'schema: ' + AGENT_IDENTITY_SCHEMA,
    'pane: ' + binding.pane,
    'agent_id: ' + binding.agentId,
    'role: ' + binding.role,
    'session_id: ' + session.sessionId,
    'trace_id: ' + session.traceId,
    'contract_ref: ' + binding.contractRef,
    'contract_sha256: ' + session.contractDigest,
    '',
    'This pane is identity-bound to the canonical MCF agent above.',
    'LEANDRO remains final human authority. MESTRE remains the orchestrator.',
    'Do not expand authority, capabilities, or evidence beyond the canonical contract.',
    '',
    session.bootstrap.trim(),
    '',
    '[MCF HANDSHAKE REQUIRED]',
    'Reply with this exact marker on one line:',
    'MCF_AGENT_READY agent_id=' + binding.agentId + ' session_id=' + session.sessionId,
  ].join('\n');
}

export function detectReadyHandshake(text, { binding, session }) {
  const haystack = String(text || '');
  const marker = 'MCF_AGENT_READY agent_id=' + binding.agentId + ' session_id=' + session.sessionId;
  return haystack.includes(marker);
}

function normalizeStringArray(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('mission_array_required');
  return value.map(item => String(item).trim()).filter(Boolean);
}

export function createMissionEnvelope({
  binding,
  session,
  input,
  envelopeId = randomUUID(),
  now = new Date().toISOString(),
}) {
  if (!binding?.agentId || !session?.sessionId || !session?.traceId) {
    throw new Error('invalid_mission_identity');
  }
  if (!input?.missionId || !String(input?.objective || '').trim()) {
    throw new Error('invalid_mission_envelope');
  }
  if (input.agentId && input.agentId !== binding.agentId) {
    throw new Error('mission_agent_mismatch');
  }
  return Object.freeze({
    schema: MISSION_ENVELOPE_SCHEMA,
    envelopeId,
    createdAt: now,
    missionId: String(input.missionId),
    parentMissionId: input.parentMissionId ? String(input.parentMissionId) : null,
    required: input.required !== false,
    agent: {
      agentId: binding.agentId,
      role: binding.role,
      pane: binding.pane,
      contractRef: binding.contractRef,
      contractDigest: session.contractDigest ?? null,
    },
    session: {
      sessionId: session.sessionId,
      traceId: session.traceId,
    },
    authority: {
      human: 'LEANDRO',
      orchestrator: 'MESTRE',
    },
    objective: String(input.objective).trim(),
    inputs: normalizeStringArray(input.inputs),
    constraints: normalizeStringArray(input.constraints),
    expectedOutputs: normalizeStringArray(input.expectedOutputs),
  });
}

export function formatMissionEnvelope(envelope) {
  const marker = 'MCF_MISSION_ACCEPTED envelope_id='
    + envelope.envelopeId
    + ' agent_id='
    + envelope.agent.agentId;
  return [
    '[MCF MISSION ENVELOPE]',
    JSON.stringify(envelope, null, 2),
    '',
    '[MCF PROTOCOL — REQUIRED ACCEPTANCE MARKER]',
    'FIRST ASSISTANT LINE MUST BE EXACTLY:',
    marker,
    'Do not paraphrase, translate, prefix, suffix, or omit this marker.',
    'Only after that exact first line, continue with the requested mission result.',
  ].join('\n');
}

export function createAgentReceipt({
  kind,
  status,
  binding,
  session,
  envelope = null,
  evidence = null,
  receiptId = randomUUID(),
  now = new Date().toISOString(),
}) {
  if (!kind || !status || !binding?.agentId || !session?.sessionId) {
    throw new Error('invalid_agent_receipt');
  }
  return Object.freeze({
    schema: AGENT_RECEIPT_SCHEMA,
    identitySchema: AGENT_IDENTITY_SCHEMA,
    receiptId,
    kind,
    status,
    createdAt: now,
    agent: {
      agentId: binding.agentId,
      role: binding.role,
      pane: binding.pane,
      contractRef: binding.contractRef,
      contractDigest: session.contractDigest ?? null,
    },
    session: {
      sessionId: session.sessionId,
      traceId: session.traceId ?? null,
    },
    envelope: envelope ? {
      envelopeId: envelope.envelopeId,
      missionId: envelope.missionId,
      sha256: stableSha256(envelope),
    } : null,
    evidence: evidence ?? null,
  });
}