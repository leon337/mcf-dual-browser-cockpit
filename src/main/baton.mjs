// Bastao visivel MCF (missao #614): quem detem a tarefa, quem revisa e
// quem aprova, por missao. Transferencia so e completa com objetivo,
// estado, artefato, evidencia e receptor (regra MCF); incompleta e
// recusada sem tocar o estado anterior. Modulo puro: persistencia e
// transporte (bridge/IPC) ficam no main/bridge.

export const BATON_SCHEMA = 'mcf-cockpit-baton/v1';

const FIELD_LIMITS = {
  missionId: 160, holder: 120, reviewer: 120, approver: 120,
  objective: 1000, state: 120, artifact: 1000, evidence: 1000, receiver: 120,
};

const ALIASES = {
  missionId: ['missionId', 'mission', 'missao', 'missão', 'taskId', 'tarefa'],
  holder: ['holder', 'detentor', 'from', 'de'],
  reviewer: ['reviewer', 'revisor'],
  approver: ['approver', 'aprovador'],
  objective: ['objective', 'objetivo'],
  state: ['state', 'estado'],
  artifact: ['artifact', 'artefato'],
  evidence: ['evidence', 'evidencia', 'evidência'],
  receiver: ['receiver', 'receptor'],
};

const REQUIRED_TRANSFER_FIELDS = ['objective', 'state', 'artifact', 'evidence', 'receiver'];

function pick(input, field) {
  for (const key of ALIASES[field]) {
    if (typeof input?.[key] === 'string' && input[key].trim()) return input[key].trim();
  }
  return null;
}

export function normalizeBatonTransfer(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'baton_transfer_object_required', missing: [...REQUIRED_TRANSFER_FIELDS] };
  }
  const values = {};
  for (const field of Object.keys(FIELD_LIMITS)) values[field] = pick(input, field);
  const missing = REQUIRED_TRANSFER_FIELDS.filter(field => !values[field]);
  if (missing.length) {
    return {
      ok: false,
      error: 'baton_transfer_incomplete',
      missing,
      message: 'Transferencia de bastao recusada: faltam ' + missing.join(', ')
        + ' (objetivo, estado, artefato, evidencia e receptor sao obrigatorios).',
    };
  }
  for (const [field, limit] of Object.entries(FIELD_LIMITS)) {
    if (values[field] && values[field].length > limit) {
      return { ok: false, error: 'baton_field_too_large', field, limit };
    }
  }
  return { ok: true, values: { ...values, missionId: values.missionId || 'default' } };
}

function normalizePersistedBaton(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const checked = normalizeBatonTransfer({
    missionId: raw.missionId, holder: raw.previousHolder,
    reviewer: raw.reviewer, approver: raw.approver,
    objective: raw.objective, state: raw.state, artifact: raw.artifact,
    evidence: raw.evidence, receiver: raw.receiver || raw.holder,
  });
  if (!checked.ok) return null;
  const v = checked.values;
  return {
    missionId: v.missionId,
    holder: v.receiver,
    previousHolder: typeof raw.previousHolder === 'string' && raw.previousHolder.trim()
      ? raw.previousHolder.trim().slice(0, FIELD_LIMITS.holder) : null,
    reviewer: v.reviewer, approver: v.approver,
    objective: v.objective, state: v.state, artifact: v.artifact,
    evidence: v.evidence, receiver: v.receiver,
    transfers: Number.isInteger(raw.transfers) && raw.transfers > 0 ? raw.transfers : 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export function createBatonStore(persisted = null) {
  const batons = new Map();
  const initial = Array.isArray(persisted?.batons) ? persisted.batons
    : Array.isArray(persisted) ? persisted : [];
  for (const raw of initial) {
    const baton = normalizePersistedBaton(raw);
    if (baton) batons.set(baton.missionId, baton);
  }
  return {
    get(missionId) {
      const id = typeof missionId === 'string' && missionId.trim() ? missionId.trim() : null;
      if (!id) return null;
      const baton = batons.get(id);
      return baton ? { ...baton } : null;
    },
    list() {
      return [...batons.values()]
        .sort((a, b) => a.missionId.localeCompare(b.missionId))
        .map(baton => ({ ...baton }));
    },
    transfer(input, now = new Date().toISOString()) {
      const checked = normalizeBatonTransfer(input);
      if (!checked.ok) return checked;
      const v = checked.values;
      const previous = batons.get(v.missionId) || null;
      const baton = {
        missionId: v.missionId,
        holder: v.receiver,
        previousHolder: previous?.holder || v.holder || null,
        reviewer: v.reviewer || previous?.reviewer || null,
        approver: v.approver || previous?.approver || null,
        objective: v.objective, state: v.state, artifact: v.artifact,
        evidence: v.evidence, receiver: v.receiver,
        transfers: (previous?.transfers || 0) + 1,
        updatedAt: now,
      };
      batons.set(v.missionId, baton);
      return { ok: true, baton: { ...baton } };
    },
    snapshot(updatedAt = new Date().toISOString()) {
      return { schema: BATON_SCHEMA, updatedAt, batons: this.list() };
    },
  };
}

function normalizeName(value) {
  return String(value || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// O detentor e um nome de agente (ex.: "Carlos"); o painel se identifica
// por id/profileId/label (ex.: muse-carlos, "Muse · Carlos"). Casa por
// igualdade normalizada com qualquer um deles ou com o sufixo do perfil.
export function batonMatchesPane(baton, pane) {
  const holder = normalizeName(baton?.holder);
  if (!holder || !pane) return false;
  const label = String(pane.label || '')
    .replace(/^Muse\s*·\s*/i, '').replace(/\s+MCF$/i, '').replace(/\s*·.*$/, '');
  const candidates = [pane.id, pane.profileId, pane.label, label].map(normalizeName);
  if (candidates.includes(holder)) return true;
  const profile = normalizeName(pane.profileId);
  return profile.endsWith(' ' + holder) || profile === 'muse ' + holder;
}
