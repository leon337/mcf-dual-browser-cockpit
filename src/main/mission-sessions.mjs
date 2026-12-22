/**
 * Sessoes paralelas por par (missao, agente) — missao MCF #629, fases 2-3.
 *
 * Modulo puro: normalizacao, registro persistente (snapshot entra/sai como
 * objeto), planner de abertura idempotente, tetos medidos/LRU e envelope.
 * Persistencia em disco, views do Electron e transporte HTTP ficam no
 * main/bridge. Identidade do agente e o perfil isolado; o rotulo
 * "Agente · Missao #N" organiza, nao identifica.
 *
 * Tetos: medidos em 2026-12-17 21:46-21:47 no leo-N43SM (PSS via
 * smaps_rollup) e registrados no snapshot da missao #629 no repo MCF:
 * renderer 109-275 MB/painel ativo (orcamentar 200 MB), suspenso ~0 MB,
 * cockpit <= 2,5 GB PSS com 10-12 ativos, wake ativo-frio 1,5-2,8 s
 * (teto de codigo 3 s). Wake de suspenso (reload) ainda nao medido.
 */

export const MISSION_SESSIONS_SCHEMA = 'mcf-cockpit-mission-sessions/v1';

// Janela de ack de missao e timeouts compativeis (#629): latencia real
// de ack medida ao vivo passou de 120s (3/3 mission_ack_not_received
// com marcador depois no DOM), entao a janela do servidor e 180s; o
// cliente de envio espera mais que a janela (240s) e o socket/request
// da bridge mais que o cliente (300s). Depois da janela, o chamador
// ainda obtem accepted=true consultando GET /v1/message-ack (status
// re-verifica o DOM e reconcilia ack tardio) — o CLI faz esse polling
// por ate ACK_STATUS_POLL_WINDOW_MS apos mission_ack_not_received.
export const MISSION_ACK_WINDOW_MS = 180000;
export const MISSION_ACK_SEND_TIMEOUT_MS = 240000;
export const MISSION_ACK_BRIDGE_TIMEOUT_MS = 300000;
export const ACK_STATUS_POLL_WINDOW_MS = 180000;
export const ACK_STATUS_POLL_INTERVAL_MS = 5000;
export const MISSION_THREAD_NEW_URL = 'https://muse.ai/thread/new';

export const MISSION_PANE_LIMITS = Object.freeze({
  // Teto global de paineis ativos (10-12 medidos; 12 = teto duro).
  maxActivePanes: 12,
  // Ao atingir o teto, suspender LRU ate teto-2.
  suspendDownTo: 10,
  budgetMbPerActivePane: 200,
  cockpitPssBudgetMb: 2560,
  // Por agente: 1 principal + 1 missao ativa.
  maxActiveMissionPanesPerAgent: 1,
  // Dwell minimo pos-resume antes de poder suspender de novo.
  dwellMs: 10 * 60 * 1000,
  // Idle secundario: missao 30 min, principal 60 min.
  idleMissionMs: 30 * 60 * 1000,
  idleMainMs: 60 * 60 * 1000,
  // MAX_PANES do registry; suspensao nao libera slot.
  maxPanes: 16,
});

// Nome do agente -> profileId canonico (identidade, missao #614).
export const AGENT_PROFILES = Object.freeze({
  atlas: 'vision-lab-web', sofia: 'muse-leonardo-paulo', emily: 'muse-emily',
  mestre: 'mestre-mcf', leo: 'leo-mcf', leonardo: 'leonardo-mcf',
  carlos: 'carlos-mcf', rafael: 'rafael-mcf', renato: 'renato-mcf',
  chatgpt: 'chat-main', gemini: 'gemini-main',
});

const AGENT_DISPLAY = Object.freeze({
  atlas: 'Atlas', sofia: 'Sofia', emily: 'Emily', mestre: 'MESTRE',
  leo: 'Léo', leonardo: 'Leonardo', carlos: 'Carlos', rafael: 'Rafael',
  renato: 'Renato', chatgpt: 'ChatGPT', gemini: 'Gemini', max: 'Max',
});

const CORE_PANE_IDS = Object.freeze(['chat', 'workspace']);

/** "629" | "#629" | 629 -> "629"; qualquer outra coisa -> null. */
export function normalizeMissionId(value) {
  if (typeof value === 'number' && Number.isInteger(value)
      && value > 0 && value <= 9999999) {
    return String(value);
  }
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^#?(\d{1,7})$/);
  if (!match) return null;
  const id = String(Number(match[1]));
  return id === '0' ? null : id;
}

/** "Emily" | "Léo" -> "emily" | "leo"; invalido -> null. */
export function normalizeAgent(value) {
  if (typeof value !== 'string') return null;
  const slug = value.trim().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return /^[a-z][a-z0-9-]{0,47}$/.test(slug) ? slug : null;
}

export function profileForAgent(agent) {
  const slug = normalizeAgent(agent);
  return slug ? (AGENT_PROFILES[slug] ?? null) : null;
}

export function agentForProfile(profileId) {
  if (typeof profileId !== 'string') return null;
  for (const [agent, profile] of Object.entries(AGENT_PROFILES)) {
    if (profile === profileId) return agent;
  }
  return null;
}

export function agentDisplayName(agent) {
  const slug = normalizeAgent(agent);
  if (!slug) return null;
  return AGENT_DISPLAY[slug]
    ?? slug.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
}

/** Rotulo padrao do painel: "Emily · Missão #627". */
export function missionPaneLabel(agent, missionId) {
  const display = agentDisplayName(agent);
  const mission = normalizeMissionId(missionId);
  if (!display || !mission) return null;
  return `${display} · Missão #${mission}`;
}

/** Inverso do rotulo, para adotar painel legado sem campos missionId/agent. */
export function parseMissionPaneLabel(label) {
  if (typeof label !== 'string') return null;
  const match = label.trim().match(/^(.+?)\s*·\s*Missão\s*#(\d{1,7})$/i);
  if (!match) return null;
  const agent = normalizeAgent(match[1]);
  const missionId = normalizeMissionId(match[2]);
  if (!agent || !missionId) return null;
  return { agent, missionId };
}

export function missionSessionKey(missionId, agent) {
  const mission = normalizeMissionId(missionId);
  const slug = normalizeAgent(agent);
  return mission && slug ? `${mission}:${slug}` : null;
}

/**
 * URL de thread registravel: somente https em muse.ai, sem credenciais.
 * A thread nova nasce em /thread/new e vira /thread/<id> apos a 1a mensagem;
 * so a forma com id serve para reabrir sem perda.
 */
export function normalizeThreadUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1000) return null;
  let parsed;
  try { parsed = new URL(value.trim()); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'muse.ai') return null;
  if (parsed.username || parsed.password) return null;
  if (!/^\/thread\/[A-Za-z0-9_-]+$/.test(parsed.pathname)) return null;
  return `https://muse.ai${parsed.pathname}`;
}

export function isReopenableThreadUrl(value) {
  const url = normalizeThreadUrl(value);
  return Boolean(url && url !== MISSION_THREAD_NEW_URL);
}

function isoOrNull(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const missionId = normalizeMissionId(raw.missionId);
  const agent = normalizeAgent(raw.agent);
  if (!missionId || !agent) return null;
  const profileId = typeof raw.profileId === 'string'
    && /^[a-z0-9][a-z0-9-]{0,47}$/.test(raw.profileId) ? raw.profileId : null;
  const paneId = typeof raw.paneId === 'string'
    && /^[a-z0-9][a-z0-9-]{0,47}$/.test(raw.paneId) ? raw.paneId : null;
  const state = ['active', 'suspended', 'closed'].includes(raw.state)
    ? raw.state : 'closed';
  return {
    missionId,
    agent,
    agentId: agent,
    profileId,
    paneId,
    // /thread/new nao e thread reabrivel e nunca sobrescreve a registrada.
    threadUrl: isReopenableThreadUrl(raw.threadUrl)
      ? normalizeThreadUrl(raw.threadUrl) : null,
    label: missionPaneLabel(agent, missionId),
    state,
    createdAt: isoOrNull(raw.createdAt),
    updatedAt: isoOrNull(raw.updatedAt),
    lastUsedAt: isoOrNull(raw.lastUsedAt),
  };
}

/**
 * Registro consultavel missao -> paineis/threads. Uma entrada por par
 * (missao, agente): registrar o mesmo par de novo atualiza a entrada,
 * nunca cria uma segunda (dedupe e requisito, duplicar e defeito).
 */
export function createMissionSessionStore(persisted = null) {
  const entries = new Map();
  const initial = Array.isArray(persisted?.sessions) ? persisted.sessions
    : Array.isArray(persisted) ? persisted : [];
  for (const raw of initial) {
    const entry = normalizeEntry(raw);
    if (entry) entries.set(missionSessionKey(entry.missionId, entry.agent), entry);
  }
  const clone = entry => (entry ? { ...entry } : null);
  return {
    get(missionId, agent) {
      const key = missionSessionKey(missionId, agent);
      return key ? clone(entries.get(key)) : null;
    },
    list({ missionId = null, agent = null } = {}) {
      const mission = missionId == null ? null : normalizeMissionId(missionId);
      const slug = agent == null ? null : normalizeAgent(agent);
      return [...entries.values()]
        .filter(entry => (!mission || entry.missionId === mission)
          && (!slug || entry.agent === slug))
        .sort((a, b) => Number(a.missionId) - Number(b.missionId)
          || a.agent.localeCompare(b.agent))
        .map(clone);
    },
    register(input, now = new Date().toISOString()) {
      const checked = normalizeEntry({ ...input, state: input?.state ?? 'active' });
      if (!checked) return null;
      const key = missionSessionKey(checked.missionId, checked.agent);
      const previous = entries.get(key) ?? null;
      const entry = {
        ...checked,
        // Nao perder a thread ja conhecida ao re-registrar sem URL.
        threadUrl: checked.threadUrl ?? previous?.threadUrl ?? null,
        profileId: checked.profileId ?? previous?.profileId ?? null,
        paneId: checked.paneId ?? previous?.paneId ?? null,
        createdAt: previous?.createdAt ?? checked.createdAt ?? now,
        updatedAt: now,
        lastUsedAt: checked.lastUsedAt ?? previous?.lastUsedAt ?? null,
      };
      entries.set(key, entry);
      return clone(entry);
    },
    touch(missionId, agent, patch = {}, now = new Date().toISOString()) {
      const key = missionSessionKey(missionId, agent);
      const previous = key ? entries.get(key) : null;
      if (!previous) return null;
      return this.register({ ...previous, ...patch, lastUsedAt: now }, now);
    },
    setState(missionId, agent, state, patch = {}, now = new Date().toISOString()) {
      const key = missionSessionKey(missionId, agent);
      const previous = key ? entries.get(key) : null;
      if (!previous) return null;
      return this.register({ ...previous, ...patch, state }, now);
    },
    snapshot(updatedAt = new Date().toISOString()) {
      return { schema: MISSION_SESSIONS_SCHEMA, updatedAt, sessions: this.list() };
    },
  };
}

function paneMissionPair(pane) {
  const missionId = normalizeMissionId(pane?.missionId);
  const agent = normalizeAgent(pane?.agent);
  // B2 (#629): campos missionId/agent sem perfil canonico do agente nao
  // identificam painel de missao — identidade e o perfil isolado, nunca
  // o campo/rotulo. Sem isso, painel em perfil alheio (ou agente fora
  // do catalogo) virava candidato a suspensao/eviccao do par errado.
  if (missionId && agent && profileForAgent(agent) === pane?.profileId) {
    return { missionId, agent, adopted: false };
  }
  const fromLabel = parseMissionPaneLabel(pane?.label);
  // Rotulo legado so adota no perfil canonico do agente: rotulo igual em
  // perfil alheio nao e painel de missao (nunca suspender/fechar alheio).
  if (fromLabel && profileForAgent(fromLabel.agent) === pane?.profileId) {
    return { ...fromLabel, adopted: true };
  }
  return null;
}

function isCorePane(pane) {
  return CORE_PANE_IDS.includes(pane?.id) || pane?.core === true;
}

function suspensionGuarded(pane) {
  return pane?.pinned === true
    || pane?.visible === true
    || pane?.maximized === true
    || pane?.holdsBaton === true
    || pane?.pendingDelivery === true
    || pane?.reconciliationRequired === true
    || pane?.generationActive === true
    || pane?.generationActive === null
    || pane?.loginOpen === true
    || pane?.loading === true;
}

function lastUsedMs(pane, entry) {
  const raw = pane?.lastUsedAt ?? entry?.lastUsedAt ?? null;
  const parsed = typeof raw === 'number' ? raw : Date.parse(raw ?? '');
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Candidatos LRU a suspensao, do menos recente para o mais recente.
 * Nunca: core, o painel alvo, suspenso, com entrega pendente/geracao/
 * login aberto, ou dentro do dwell pos-resume. Painel de missao vem
 * antes de principal em empate de idade (principal e a conversa geral).
 */
export function planSuspensionCandidates({
  panes = [], sessions = [], excludePaneIds = [], now = Date.now(),
  limits = MISSION_PANE_LIMITS,
} = {}) {
  const excluded = new Set(excludePaneIds);
  const byKey = new Map(sessions.map(entry => [
    missionSessionKey(entry.missionId, entry.agent), entry,
  ]));
  return panes
    .filter(pane => pane && !pane.suspended && !isCorePane(pane)
      && !excluded.has(pane.id) && !suspensionGuarded(pane))
    .filter(pane => {
      const resumedAt = typeof pane.resumedAt === 'number'
        ? pane.resumedAt : Date.parse(pane.resumedAt ?? '');
      return !Number.isFinite(resumedAt) || now - resumedAt >= limits.dwellMs;
    })
    .map(pane => {
      const pair = paneMissionPair(pane);
      const entry = pair ? byKey.get(missionSessionKey(pair.missionId, pair.agent)) : null;
      return { pane, pair, usedAt: lastUsedMs(pane, entry) };
    })
    .sort((a, b) => {
      const aUsed = a.usedAt ?? Number.POSITIVE_INFINITY;
      const bUsed = b.usedAt ?? Number.POSITIVE_INFINITY;
      if (aUsed !== bUsed) return aUsed - bUsed;
      return Number(Boolean(b.pair)) - Number(Boolean(a.pair));
    })
    .map(({ pane }) => pane.id);
}

/**
 * Plano de abertura idempotente do par (missao, agente).
 * Retorna uma acao: reuse (painel existe; wake se suspenso), reopen
 * (painel fechado, thread registrada), create (thread nova) ou blocked
 * (erro explicito, nunca adivinhar/duplicar). O plano carrega tambem as
 * suspensoes LRU e a eviccao de slot necessarias para respeitar os tetos.
 */
export function planMissionSessionOpen({
  missionId, agent, profileId = null, panes = [], sessions = [],
  now = Date.now(), limits = MISSION_PANE_LIMITS, excludeSuspendPaneIds = [],
} = {}) {
  const mission = normalizeMissionId(missionId);
  const slug = normalizeAgent(agent);
  if (!mission) return { ok: false, action: 'blocked', error: 'invalid_mission_id' };
  if (!slug) return { ok: false, action: 'blocked', error: 'invalid_agent' };
  const canonicalProfile = profileForAgent(slug);
  // B2 (#629): agente fora do catalogo nao ganha identidade de um
  // profileId arbitrario fornecido pelo chamador; sem perfil canonico
  // nao ha sessao de missao (fail-closed, como no CLI).
  if (!canonicalProfile) {
    return { ok: false, action: 'blocked', error: 'agent_profile_unknown', agent: slug };
  }
  const profile = profileId ?? canonicalProfile;
  if (canonicalProfile && profile !== canonicalProfile) {
    return {
      ok: false, action: 'blocked', error: 'profile_agent_mismatch',
      agent: slug, profileId: profile, expectedProfileId: canonicalProfile,
    };
  }
  const label = missionPaneLabel(slug, mission);
  const entry = sessions.find(item => normalizeMissionId(item?.missionId) === mission
    && normalizeAgent(item?.agent) === slug) ?? null;

  const matching = panes.filter(pane => {
    const pair = paneMissionPair(pane);
    return pair && pair.missionId === mission && pair.agent === slug
      && pane.profileId === profile;
  });
  if (matching.length > 1) {
    return {
      ok: false, action: 'blocked', error: 'ambiguous_mission_pane',
      missionId: mission, agent: slug,
      candidates: matching.map(pane => ({
        paneId: pane.id, label: pane.label ?? null, suspended: pane.suspended === true,
      })),
    };
  }
  const existing = matching[0] ?? null;
  const activePanes = panes.filter(pane => pane && !pane.suspended);
  const targetAlreadyActive = Boolean(existing && !existing.suspended);

  // Suspensoes necessarias: teto por agente (outra missao ativa do mesmo
  // agente) e teto global (LRU ate teto-2 ao atingir o teto). Reuse de
  // painel ja ativo tambem corrige violacao preexistente dos tetos, mas
  // sem bloquear o reuse se a suspensao nao for possivel (warning).
  const suspendPaneIds = [];
  const excludedSuspend = new Set(excludeSuspendPaneIds);
  let capWarning = null;
  const otherMissionActive = panes.filter(pane => {
    if (!pane || pane.suspended || pane.id === existing?.id) return false;
    const pair = paneMissionPair(pane);
    return pair && pair.agent === slug && pair.missionId !== mission;
  });
  for (const pane of otherMissionActive) {
    const resumedAt = typeof pane.resumedAt === 'number'
      ? pane.resumedAt : Date.parse(pane.resumedAt ?? '');
    const inDwell = Number.isFinite(resumedAt) && now - resumedAt < limits.dwellMs;
    if (isCorePane(pane) || suspensionGuarded(pane) || inDwell
        || excludedSuspend.has(pane.id)) {
      if (!targetAlreadyActive) {
        return {
          ok: false, action: 'blocked', error: 'agent_mission_pane_busy',
          missionId: mission, agent: slug, paneId: pane.id,
          reason: inDwell ? 'dwell' : 'guarded',
          message: `Agente ${slug} ja tem painel de missao ativo e nao suspensivel: ${pane.id}`,
        };
      }
      capWarning = 'agent_mission_cap_violation';
      continue;
    }
    suspendPaneIds.push(pane.id);
  }
  const activeAfterAgentCap = activePanes.length - suspendPaneIds.length;
  const ceilingNeed = targetAlreadyActive
    ? Math.max(0, activeAfterAgentCap - limits.maxActivePanes)
    : activeAfterAgentCap >= limits.maxActivePanes
      ? activeAfterAgentCap - limits.suspendDownTo : 0;
  if (ceilingNeed > 0) {
    const candidates = planSuspensionCandidates({
      panes, sessions, now, limits,
      excludePaneIds: [...suspendPaneIds, ...excludedSuspend,
        ...(existing ? [existing.id] : [])],
    });
    if (candidates.length < ceilingNeed) {
      if (!targetAlreadyActive) {
        return {
          ok: false, action: 'blocked', error: 'active_pane_ceiling',
          missionId: mission, agent: slug,
          activePanes: activePanes.length, maxActivePanes: limits.maxActivePanes,
          suspendable: candidates,
          message: `Teto de ${limits.maxActivePanes} paineis ativos atingido e nao ha `
            + 'candidatos LRU suspensiveis suficientes (dwell/guardas).',
        };
      }
      capWarning = 'active_pane_ceiling_violation';
      suspendPaneIds.push(...candidates);
    } else {
      suspendPaneIds.push(...candidates.slice(0, ceilingNeed));
    }
  }

  if (existing) {
    const pair = paneMissionPair(existing);
    return {
      ok: true, action: 'reuse', missionId: mission, agent: slug,
      profileId: profile, label, paneId: existing.id,
      wake: existing.suspended === true,
      adopt: pair?.adopted === true,
      threadUrl: normalizeThreadUrl(existing.url) ?? entry?.threadUrl ?? null,
      suspendPaneIds,
      ...(capWarning ? { warning: capWarning } : {}),
    };
  }

  // Sem painel: reabrir a thread registrada ou criar thread nova.
  // Slot: MAX_PANES cheio exige evictar painel de missao suspenso (LRU),
  // mantendo a thread dele no registro (fechamento sem perda).
  let evictPaneId = null;
  if (panes.length >= limits.maxPanes) {
    const byKey = new Map(sessions.map(item => [
      missionSessionKey(item.missionId, item.agent), item,
    ]));
    const evictable = panes
      // B3 (#629): evictar (fechar) exige as mesmas guardas de suspender
      // — pendente de entrega/ack, reconciliacao, login, visivel/
      // maximizado, bastao ou geracao desconhecida nunca evictam.
      .filter(pane => pane?.suspended && !isCorePane(pane) && paneMissionPair(pane)
        && !suspensionGuarded(pane))
      .map(pane => {
        const pair = paneMissionPair(pane);
        const item = byKey.get(missionSessionKey(pair.missionId, pair.agent));
        return { pane, usedAt: lastUsedMs(pane, item) };
      })
      .sort((a, b) => (a.usedAt ?? Number.POSITIVE_INFINITY)
        - (b.usedAt ?? Number.POSITIVE_INFINITY));
    if (!evictable.length) {
      return {
        ok: false, action: 'blocked', error: 'pane_limit_reached',
        missionId: mission, agent: slug, maxPanes: limits.maxPanes,
        message: `MAX_PANES=${limits.maxPanes} cheio e nenhum painel de missao `
          + 'suspenso evictavel; fechar um painel manualmente.',
      };
    }
    evictPaneId = evictable[0].pane.id;
  }

  const reopenUrl = isReopenableThreadUrl(entry?.threadUrl) ? entry.threadUrl : null;
  return {
    ok: true,
    action: reopenUrl ? 'reopen' : 'create',
    missionId: mission, agent: slug, profileId: profile, label,
    url: reopenUrl ?? MISSION_THREAD_NEW_URL,
    threadUrl: reopenUrl,
    suspendPaneIds,
    evictPaneId,
  };
}

/**
 * Sweep idle/LRU (gatilho secundario): lista paineis ociosos alem do
 * limite (missao 30 min, principal 60 min), respeitando dwell e guardas.
 * Quem executa decide dry-run ou suspensao de verdade.
 */
export function planIdleSweep({
  panes = [], sessions = [], now = Date.now(), limits = MISSION_PANE_LIMITS,
} = {}) {
  const byKey = new Map(sessions.map(entry => [
    missionSessionKey(entry.missionId, entry.agent), entry,
  ]));
  const candidates = planSuspensionCandidates({ panes, sessions, now, limits });
  return candidates.filter(paneId => {
    const pane = panes.find(item => item.id === paneId);
    const pair = paneMissionPair(pane);
    const entry = pair ? byKey.get(missionSessionKey(pair.missionId, pair.agent)) : null;
    const usedAt = lastUsedMs(pane, entry);
    if (usedAt == null) return false;
    const idleLimit = pair ? limits.idleMissionMs : limits.idleMainMs;
    return now - usedAt >= idleLimit;
  });
}

/**
 * Resolucao estrita de painel para envio/leitura (fase 3).
 * Com missao: so o painel do par. Sem missao: painel unico do perfil;
 * mais de um e ambiguidade explicita, nunca o primeiro da lista.
 * Alvo que ja e um paneId existente resolve direto.
 */
export function resolveAgentPane({ panes = [], target, missionId = null } = {}) {
  const byId = panes.find(pane => pane?.id === target);
  if (byId && missionId == null) return { ok: true, pane: byId };
  if (byId && missionId != null) {
    const missionCheck = normalizeMissionId(missionId);
    if (!missionCheck) return { ok: false, error: 'invalid_mission_id' };
    const pair = paneMissionPair(byId);
    if (pair && pair.missionId === missionCheck) return { ok: true, pane: byId };
    return {
      ok: false, error: 'mission_pane_not_found', missionId: missionCheck, target,
    };
  }
  const profile = profileForAgent(target) ?? target;
  const mission = missionId == null ? null : normalizeMissionId(missionId);
  if (missionId != null && !mission) {
    return { ok: false, error: 'invalid_mission_id' };
  }
  const candidates = panes.filter(pane => pane?.profileId === profile);
  if (mission) {
    const agent = normalizeAgent(target) ?? agentForProfile(profile);
    const matching = candidates.filter(pane => {
      const pair = paneMissionPair(pane);
      return pair && pair.missionId === mission
        && (!agent || pair.agent === agent);
    });
    if (matching.length === 1) return { ok: true, pane: matching[0] };
    if (matching.length > 1) {
      return {
        ok: false, error: 'ambiguous_mission_pane', missionId: mission,
        candidates: matching.map(pane => ({
          paneId: pane.id, label: pane.label ?? null,
          missionId: paneMissionPair(pane)?.missionId ?? null,
          suspended: pane.suspended === true,
        })),
      };
    }
    return { ok: false, error: 'mission_pane_not_found', missionId: mission, target };
  }
  if (candidates.length === 1) return { ok: true, pane: candidates[0] };
  if (candidates.length > 1) {
    return {
      ok: false, error: 'ambiguous_pane', target,
      candidates: candidates.map(pane => ({
        paneId: pane.id, label: pane.label ?? null,
        missionId: paneMissionPair(pane)?.missionId ?? null,
        suspended: pane.suspended === true,
      })),
      message: `Mais de um painel para ${target}; use --mission N ou o paneId. `
        + 'Nunca adivinhar painel.',
    };
  }
  return { ok: false, error: 'pane_not_found', target };
}

/**
 * Envelope da fase 1: carrega missao e thread de origem; a resposta
 * retorna a thread de origem da missao, nunca a conversa principal.
 * Idempotente: mensagem que ja carrega o cabecalho da mesma missao
 * nao ganha um segundo cabecalho.
 */
// Remetentes externos registrados (#674): agente sem painel/perfil no
// cockpit (Max/OpenClaw, relay que acorda paineis via mcf-msg) pode ser
// remetente declarado e validado (--from Max), nunca destinatario:
// fora de AGENT_PROFILES, profileForAgent('max') segue null e nenhum
// painel de missao e aberto para ele. Identidade segue nao-texto-livre.
export const EXTERNAL_SENDERS = Object.freeze(['max']);
const KNOWN_SENDERS = Object.freeze([
  ...Object.keys(AGENT_PROFILES), ...EXTERNAL_SENDERS, 'leandro',
]);
/** Remetente valido: agente conhecido ou Leandro; nunca texto livre. */
export function validateSender(from) {
  if (from == null || from === '') return { ok: true, sender: null };
  const slug = normalizeAgent(from);
  if (!slug || !KNOWN_SENDERS.includes(slug)) {
    return { ok: false, error: 'invalid_sender', from: String(from).slice(0, 80) };
  }
  return { ok: true, sender: agentDisplayName(slug) ?? slug, agentId: slug };
}

export function buildMissionEnvelope({
  from = null, missionId, originThreadUrl = null, originPaneId = null,
  message, ackMarker = null,
} = {}) {
  const mission = normalizeMissionId(missionId);
  const text = typeof message === 'string' ? message : '';
  if (!mission || !text.trim()) return text;
  const head = text.split('\n').slice(0, 6).join('\n');
  if (head.includes('[MCF Message v2]')
      && new RegExp('^Miss(?:\\u00e3|a)o:\\s*#' + mission + '\\s*$', 'm').test(head)) {
    return text;
  }
  const oneLine = (value, limit) => (typeof value === 'string'
    ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, limit) : '');
  // B4 (#629): sem remetente identificado, o envelope diz isso — nunca
  // assume Atlas (identidade nao se presume; --from e validado a parte).
  const sender = oneLine(from, 80) || 'remetente não identificado';
  const originPane = oneLine(originPaneId, 80);
  const origin = normalizeThreadUrl(originThreadUrl)
    ?? (originPane ? `painel ${originPane}` : null);
  const lines = [
    `[${sender} · MCF Multichat]`,
    '[MCF Message v2]',
    `Remetente: ${sender}`,
    `Missão: #${mission}`,
    `Thread de origem: ${origin ?? `thread da missão #${mission} (responder nesta thread)`}`,
    'Responder em: thread de origem da missão (não na conversa principal)',
    ...(ackMarker ? [
      `Ack obrigatório: responda primeiro só com o marcador ${ackMarker} e depois execute.`,
    ] : []),
    '---',
    text,
  ];
  return lines.join('\n');
}

export function parseMissionEnvelope(text) {
  if (typeof text !== 'string') return null;
  const mission = text.match(/^Miss(?:ã|a)o:\s*#(\d{1,7})\s*$/m);
  if (!mission) return null;
  const origin = text.match(/^Thread de origem:\s*(.+)$/m);
  const sender = text.match(/^Remetente:\s*(.+)$/m);
  return {
    missionId: normalizeMissionId(mission[1]),
    origin: origin ? origin[1].trim() : null,
    from: sender ? sender[1].trim() : null,
  };
}
