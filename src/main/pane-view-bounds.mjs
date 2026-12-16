import {
  calculatePaneViewLayout,
  calculateStageViewLayout,
  normalizePaneSplitRatio,
  normalizeStageMode,
} from './pane-layout.mjs';

function validContentSize(size) {
  return Array.isArray(size)
    && Number.isFinite(size[0]) && size[0] > 0
    && Number.isFinite(size[1]) && size[1] > 0;
}

function paneGridShape(paneCount) {
  const columns = paneCount <= 1 ? 1 : 2;
  return { columns, rows: Math.max(1, Math.ceil(paneCount / columns)) };
}

function forEachLivePaneView(panes, paneViews, apply) {
  for (const pane of panes) {
    const view = paneViews?.get?.(pane.id);
    if (!view || view.webContents?.isDestroyed?.()) continue;
    apply(view, pane);
  }
}

/**
 * Applies pane bounds only when Electron exposes a real, positive client size.
 *
 * Invalid, hidden or minimized dimensions are a boundary condition, not a
 * layout input. Returning "deferred" leaves native views at their previous
 * valid bounds; resize/show/restore events retry naturally.
 */
export function applyPaneViewBounds({
  window,
  panes = [],
  paneViews,
  displayMode = 'cockpit',
  layoutMode = 'grid',
  stageMode = '1x',
  pinnedPaneId = null,
  maximizedPaneId = null,
  stagePaneIds = null,
  splitRatio = 0.5,
  gridProportions = null,
  appBarHeight = 48,
  stageStripHeight = 36,
  paneToolbarHeight = 64,
  statusHeight = 28,
  gap = 8,
} = {}) {
  if (!window || window.isDestroyed?.()) {
    return { status: 'unavailable', reason: 'window_destroyed' };
  }

  const paneCount = panes.length;
  const shape = paneGridShape(paneCount);
  const ratio = normalizePaneSplitRatio(splitRatio);

  // Control Center intentionally hides provider views. This path does not
  // depend on the BrowserWindow's client dimensions.
  if (displayMode !== 'cockpit') {
    forEachLivePaneView(panes, paneViews, (view) => {
      view.setBounds({ x: 0, y: appBarHeight, width: 0, height: 0 });
    });
    return { status: 'hidden', paneCount, ...shape, ratio };
  }

  if (window.isMinimized?.()) {
    return { status: 'deferred', reason: 'window_minimized', paneCount, ...shape, ratio };
  }

  // The primary BrowserWindow is intentionally created with show:false.
  // Do not query or apply native bounds until the first show event.
  if (window.isVisible?.() === false) {
    return { status: 'deferred', reason: 'window_not_visible', paneCount, ...shape, ratio };
  }

  let contentSize;
  try {
    contentSize = window.getContentSize();
  } catch {
    return { status: 'deferred', reason: 'content_size_unavailable', paneCount, ...shape, ratio };
  }

  if (!validContentSize(contentSize)) {
    return {
      status: 'deferred',
      reason: 'invalid_content_size',
      width: contentSize?.[0] ?? null,
      height: contentSize?.[1] ?? null,
      paneCount,
      ...shape,
      ratio,
    };
  }

  const [width, height] = contentSize;

  if (layoutMode === 'stage') {
    const paneIds = panes.map(p => p.id);
    const resolvedPinned = pinnedPaneId && paneIds.includes(pinnedPaneId)
      ? pinnedPaneId
      : (paneIds[0] ?? null);
    // Suspended panes occupy no grid cell (chip only); they have no live
    // view, and the next live panes fill the grade slots instead.
    const suspendedIds = new Set(panes.filter(p => p.suspended === true).map(p => p.id));
    const orderedStageIds = (Array.isArray(stagePaneIds)
      ? [
        ...stagePaneIds.filter(id => id !== resolvedPinned && paneIds.includes(id)),
        ...paneIds.filter(id => id !== resolvedPinned && !stagePaneIds.includes(id)),
      ]
      : paneIds.filter(id => id !== resolvedPinned))
      .filter(id => !suspendedIds.has(id));

    const layout = calculateStageViewLayout({
      width,
      height,
      pinnedPaneId: resolvedPinned,
      maximizedPaneId,
      stagePaneIds: orderedStageIds,
      stageMode: normalizeStageMode(stageMode),
      splitRatio: ratio,
      gridProportions,
      appBarHeight,
      stageStripHeight,
      paneToolbarHeight,
      statusHeight,
      gap,
    });

    if (window.isDestroyed?.()) {
      return { status: 'unavailable', reason: 'window_destroyed' };
    }

    forEachLivePaneView(panes, paneViews, (view, pane) => {
      const bounds = layout.boundsById[pane.id] ?? { x: 0, y: appBarHeight, width: 0, height: 0 };
      view.setBounds(bounds);
    });

    return {
      status: 'applied',
      paneCount,
      columns: layout.stageColumns,
      rows: layout.stageRows,
      ...layout,
    };
  }

  const layout = calculatePaneViewLayout({
    width,
    height,
    paneCount,
    splitRatio: ratio,
    appBarHeight,
    paneToolbarHeight,
    statusHeight,
    gap,
  });

  if (window.isDestroyed?.()) {
    return { status: 'unavailable', reason: 'window_destroyed' };
  }

  layout.bounds.forEach((bounds, index) => {
    const pane = panes[index];
    const view = pane ? paneViews?.get?.(pane.id) : null;
    if (!view || view.webContents?.isDestroyed?.()) return;
    view.setBounds(bounds);
  });

  return { status: 'applied', paneCount, ...layout };
}
