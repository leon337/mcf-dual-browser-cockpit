/**
 * In-process pane inventory. No browser content, credentials or URLs are stored.
 * Existing bridge aliases remain supported; new panes use stable IDs.
 * The UI and bridge should share this registry rather than maintain hardcoded lists.
 */
export const MAX_PANES_PER_INSTANCE = 4;
const PANE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const LEGACY_ALIASES = Object.freeze({
  emilly: 'chat',
  emily: 'chat',
  sophia: 'workspace',
  sofia: 'workspace',
});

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

  register({ id, provider, partition, view = null } = {}) {
    if (!PANE_ID.test(String(id ?? ''))) throw new TypeError('invalid_pane_id');
    if (!PANE_ID.test(String(provider ?? ''))) throw new TypeError('invalid_provider');
    if (typeof partition !== 'string' || !partition.startsWith('persist:') || partition.length > 120) {
      throw new TypeError('invalid_partition');
    }
    if (this.#panes.has(id)) throw new Error('pane_already_registered');
    if (this.#panes.size >= this.#maxPanes) throw new RangeError('pane_limit_reached');
    for (const pane of this.#panes.values()) {
      if (pane.partition === partition) throw new Error('partition_already_registered');
    }
    const entry = { id, provider, partition, view };
    this.#panes.set(id, entry);
    return this.describe(id);
  }

  resolveId(requested) {
    if (typeof requested !== 'string') return null;
    const id = requested.trim().toLowerCase();
    const resolved = LEGACY_ALIASES[id] ?? id;
    return this.#panes.has(resolved) ? resolved : null;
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
    const { provider, partition, view } = this.#panes.get(id);
    const wc = view?.webContents ?? view;
    return Object.freeze({
      instanceId: this.#instanceId,
      id,
      provider,
      partition,
      available: Boolean(wc && !wc.isDestroyed?.()),
    });
  }

  list() {
    return [...this.#panes.keys()].map(id => this.describe(id));
  }

  unregister(requested) {
    const id = this.resolveId(requested);
    return id ? this.#panes.delete(id) : false;
  }
}
