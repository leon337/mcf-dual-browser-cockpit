/**
 * Per-instance pane registry. It stores pane identity and profile metadata only;
 * browser contents, cookies, credentials and live URLs never enter the registry.
 */
export const MAX_PANES_PER_INSTANCE = 16;
export const SUPPORTED_PROVIDERS = Object.freeze(['chatgpt', 'gemini', 'web']);
export const SHARED_WORKSPACE_PARTITION = 'persist:mcf-workspace';
const PANE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
// P0 #629: aliases legados sofia->workspace / emily->chat removidos.
// Identidade e o perfil isolado; nome de agente nunca resolve para o
// painel core de outro servico (Gemini/ChatGPT).

const MISSION_ID = /^\d{1,7}$/;
const AGENT_SLUG = /^[a-z][a-z0-9-]{0,47}$/;

export class PaneRegistry {
  #instanceId;
  #maxPanes;
  #panes = new Map();

  constructor({ instanceId, maxPanes = MAX_PANES_PER_INSTANCE } = {}) {
    if (!PANE_ID.test(String(instanceId ?? ''))) throw new TypeError('invalid_instance_id');
    if (!Number.isInteger(maxPanes) || maxPanes < 2 || maxPanes > MAX_PANES_PER_INSTANCE) {
      throw new RangeError('invalid_pane_limit');
    }
    this.#instanceId = instanceId;
    this.#maxPanes = maxPanes;
  }

  register({ id, provider, profileId, partition, label = '', initialUrl = '', view = null, suspended = false, missionId = null, agent = null } = {}) {
    if (!PANE_ID.test(String(id ?? ''))) throw new TypeError('invalid_pane_id');
    if (!SUPPORTED_PROVIDERS.includes(provider)) throw new TypeError('unsupported_provider');
    if (!PANE_ID.test(String(profileId ?? ''))) throw new TypeError('invalid_profile_id');
    if (typeof partition !== 'string' || !partition.startsWith('persist:') || partition.length > 120) {
      throw new TypeError('invalid_partition');
    }
    if (typeof label !== 'string' || label.length > 80) throw new TypeError('invalid_label');
    if (typeof initialUrl !== 'string' || initialUrl.length > 1000) throw new TypeError('invalid_initial_url');
    // Par (missao, agente) da sessao paralela (#629): ambos ou nenhum.
    const mission = missionId == null ? null : String(missionId);
    if ((mission === null) !== (agent === null)) throw new TypeError('invalid_mission_pair');
    if (mission !== null && (!MISSION_ID.test(mission) || !AGENT_SLUG.test(String(agent)))) {
      throw new TypeError('invalid_mission_pair');
    }
    if (this.#panes.has(id)) throw new Error('pane_already_registered');
    if (this.#panes.size >= this.#maxPanes) throw new RangeError('pane_limit_reached');

    const isSharedWorkspace = partition === SHARED_WORKSPACE_PARTITION
      && (provider === 'web' || provider === 'gemini');

    for (const pane of this.#panes.values()) {
      if (pane.partition !== partition) continue;
      const existingSharedWorkspace = pane.partition === SHARED_WORKSPACE_PARTITION
        && (pane.provider === 'web' || pane.provider === 'gemini');
      if (isSharedWorkspace && existingSharedWorkspace) continue;
      if (pane.profileId !== profileId || pane.provider !== provider) {
        throw new Error('partition_profile_mismatch');
      }
    }
    if (mission !== null) {
      for (const pane of this.#panes.values()) {
        if (pane.missionId === mission && pane.agent === agent) {
          throw new Error('mission_pane_duplicate');
        }
      }
    }
    const entry = { id, provider, profileId, partition, label, initialUrl, view, suspended: suspended === true, missionId: mission, agent };
    this.#panes.set(id, entry);
    return this.describe(id);
  }

  resolveId(requested) {
    if (typeof requested !== 'string') return null;
    const id = requested.trim().toLowerCase();
    return this.#panes.has(id) ? id : null;
  }

  getWebContents(requested) {
    const id = this.resolveId(requested);
    if (!id) return null;
    const view = this.#panes.get(id).view;
    const wc = view?.webContents ?? view;
    return wc && !wc.isDestroyed?.() ? wc : null;
  }

  describe(requested) {
    const id = this.resolveId(requested);
    if (!id) return null;
    const { provider, profileId, label, initialUrl, view, suspended, missionId, agent } = this.#panes.get(id);
    const wc = view?.webContents ?? view;
    return Object.freeze({
      instanceId: this.#instanceId,
      id,
      provider,
      profileId,
      label,
      initialUrl,
      suspended: suspended === true,
      missionId: missionId ?? null,
      agent: agent ?? null,
      agentId: agent ?? null,
      available: Boolean(wc && !wc.isDestroyed?.()),
    });
  }

  list() {
    return [...this.#panes.keys()].map(id => this.describe(id));
  }

  isSuspended(requested) {
    const id = this.resolveId(requested);
    return id ? this.#panes.get(id).suspended === true : false;
  }

  // Suspension destroys the view (done by caller) but keeps identity,
  // profile and the last URL so focus can recreate it with login intact.
  suspend(requested, lastUrl = '') {
    const id = this.resolveId(requested);
    if (!id) return false;
    const entry = this.#panes.get(id);
    entry.view = null;
    entry.suspended = true;
    if (typeof lastUrl === 'string' && lastUrl && lastUrl.length <= 1000) {
      entry.initialUrl = lastUrl;
    }
    return true;
  }

  attachView(requested, view) {
    const id = this.resolveId(requested);
    if (!id || !view) return false;
    const entry = this.#panes.get(id);
    entry.view = view;
    entry.suspended = false;
    return true;
  }

  // Adota painel legado (rotulo "Agente · Missao #N" sem campos) para o
  // par (missao, agente), com o mesmo dedupe do register (#629).
  assignMission(requested, { missionId = null, agent = null } = {}) {
    const id = this.resolveId(requested);
    if (!id) return null;
    const mission = missionId == null ? null : String(missionId);
    if ((mission === null) !== (agent === null)) throw new TypeError('invalid_mission_pair');
    if (mission !== null && (!MISSION_ID.test(mission) || !AGENT_SLUG.test(String(agent)))) {
      throw new TypeError('invalid_mission_pair');
    }
    if (mission !== null) {
      for (const pane of this.#panes.values()) {
        if (pane.id !== id && pane.missionId === mission && pane.agent === agent) {
          throw new Error('mission_pane_duplicate');
        }
      }
    }
    const entry = this.#panes.get(id);
    entry.missionId = mission;
    entry.agent = agent;
    return this.describe(id);
  }

  unregister(requested) {
    const id = this.resolveId(requested);
    return id ? this.#panes.delete(id) : false;
  }

  reset() {
    const previousCount = this.#panes.size;
    this.#panes.clear();
    return previousCount;
  }
}
