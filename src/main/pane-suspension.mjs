/**
 * Pane suspension policy (mission #603, stages 2-3).
 * Pure logic only: deciding which panes may be suspended and which panes
 * restore live at boot. Destroying/recreating views lives in main.mjs;
 * the persistent partition keeps the login, so suspension loses no session.
 */
export const CORE_PANE_IDS = Object.freeze(['chat', 'workspace']);

const STAGE_CAPACITY = Object.freeze({ '1x': 1, '2x': 2, '2x2': 4, '3x2': 6, '3x3': 9 });

export function stageCapacity(stageMode) {
  return STAGE_CAPACITY[stageMode] ?? 1;
}

/**
 * Returns a stable error code when suspension must be refused, else null.
 * Fail-closed: unknown generation state also blocks.
 */
export function suspensionBlockReason({
  paneId,
  suspended = false,
  auxWindowOpen = false,
  bridgeBusy = false,
  queueDepth = 0,
  reconciliationRequired = false,
  generationActive = false,
  loading = false,
} = {}) {
  if (!paneId) return 'pane_not_found';
  if (CORE_PANE_IDS.includes(paneId)) return 'core_pane_cannot_be_suspended';
  if (suspended) return 'pane_already_suspended';
  if (auxWindowOpen) return 'pane_aux_window_open';
  if (reconciliationRequired) return 'pane_reconciliation_required';
  if (bridgeBusy || Number(queueDepth) > 0) return 'pane_delivery_in_progress';
  if (generationActive === true) return 'pane_generation_active';
  if (generationActive === null) return 'pane_generation_unknown';
  if (loading) return 'pane_loading';
  return null;
}

/**
 * Boot plan: which saved panes restore with a live view and which restore
 * suspended (metadata only, recreated on focus).
 * Live = core panes + pinned + visible stage slots. A pane saved as
 * suspended stays suspended unless it is pinned/visible at boot.
 * With lazyRestore off, everything restores live (previous behaviour),
 * except panes explicitly saved as suspended.
 */
export function planBootPanes({
  savedPanes = [],
  pinnedPaneId = null,
  stagePaneOrder = [],
  stageMode = '1x',
  lazyRestore = true,
} = {}) {
  const ids = savedPanes.map(pane => pane?.id).filter(id => typeof id === 'string' && id);
  const capacity = stageCapacity(stageMode);
  const orderedStage = [
    ...stagePaneOrder.filter(id => id !== pinnedPaneId && ids.includes(id)),
    ...ids.filter(id => id !== pinnedPaneId && !stagePaneOrder.includes(id)),
  ];
  const visible = new Set(orderedStage.slice(0, capacity));
  const plan = new Map();
  for (const pane of savedPanes) {
    const id = pane?.id;
    if (typeof id !== 'string' || !id) continue;
    if (CORE_PANE_IDS.includes(id)) { plan.set(id, 'live'); continue; }
    const onScreen = id === pinnedPaneId || visible.has(id);
    if (pane.suspended === true && !onScreen) { plan.set(id, 'suspended'); continue; }
    if (!lazyRestore) { plan.set(id, pane.suspended === true ? 'suspended' : 'live'); continue; }
    plan.set(id, onScreen ? 'live' : 'suspended');
  }
  return plan;
}