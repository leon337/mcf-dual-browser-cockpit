const finiteNumber = (value, name, { min = 0 } = {}) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min) {
    throw new RangeError(`invalid_${name}`);
  }
  return number;
};

export const STAGE_MODES = Object.freeze(['1x', '2x', '2x2']);

/**
 * Chrome vertical budget per mode. Classic: appbar 48 + stage strip 36 +
 * pane toolbar (meta + address bar) 64 + statusbar 28 = 176px.
 * Compact (approved redesign): single 36px top bar (agent chips, search,
 * grid modes, bridge/takeover/pause icons) + 28px pane title strip, no
 * stage strip, no per-pane address bar, no statusbar = 64px.
 */
export const CHROME_LAYOUTS = Object.freeze({
  classic: Object.freeze({
    appBarHeight: 48, stageStripHeight: 36, paneToolbarHeight: 64, statusHeight: 28,
  }),
  compact: Object.freeze({
    appBarHeight: 36, stageStripHeight: 0, paneToolbarHeight: 28, statusHeight: 0,
  }),
});

export function chromeLayoutFor(compactChrome = true) {
  const layout = compactChrome ? CHROME_LAYOUTS.compact : CHROME_LAYOUTS.classic;
  return {
    ...layout,
    totalChromeHeight: layout.appBarHeight + layout.stageStripHeight
      + layout.paneToolbarHeight + layout.statusHeight,
  };
}

export function normalizeStageMode(value = '1x') {
  const mode = String(value || '1x').trim().toLowerCase();
  return STAGE_MODES.includes(mode) ? mode : '1x';
}

export function stageSlotCapacity(stageMode = '1x') {
  const mode = normalizeStageMode(stageMode);
  if (mode === '2x2') return 4;
  if (mode === '2x') return 2;
  return 1;
}

export function normalizePaneSplitRatio(value = 0.5) {
  const requestedRatio = Number(value);
  return Math.min(0.72, Math.max(0.28,
    Number.isFinite(requestedRatio) ? requestedRatio : 0.5));
}

/**
 * Computes the native WebContentsView rectangles for the responsive pane grid.
 * With multiple panes, the configured ratio applies to both grid columns.
 * Input dimensions are intentionally strict; callers must validate native
 * window measurements at the Electron boundary before calling this function.
 */
export function calculatePaneViewLayout({
  width,
  height,
  paneCount,
  splitRatio = 0.5,
  appBarHeight = 48,
  paneToolbarHeight = 64,
  statusHeight = 28,
  gap = 8,
} = {}) {
  const viewWidth = finiteNumber(width, 'width', { min: 1 });
  const viewHeight = finiteNumber(height, 'height', { min: 1 });
  if (!Number.isInteger(paneCount) || paneCount < 0) {
    throw new RangeError('invalid_pane_count');
  }

  const appBar = finiteNumber(appBarHeight, 'app_bar_height');
  const toolbar = finiteNumber(paneToolbarHeight, 'pane_toolbar_height');
  const status = finiteNumber(statusHeight, 'status_height');
  const gutter = finiteNumber(gap, 'gap');

  const ratio = normalizePaneSplitRatio(splitRatio);
  const columns = paneCount <= 1 ? 1 : 2;
  const rows = Math.max(1, Math.ceil(paneCount / columns));
  const availableWidth = Math.max(columns,
    Math.floor(viewWidth - gutter * (columns - 1)));
  const firstColumnWidth = columns === 1
    ? availableWidth
    : Math.min(availableWidth - 1, Math.max(1, Math.floor(availableWidth * ratio)));
  const columnWidths = columns === 1
    ? [availableWidth]
    : [firstColumnWidth, availableWidth - firstColumnWidth];

  const totalHeight = Math.max(120, viewHeight - appBar - status);
  const cellHeight = Math.max(1,
    (totalHeight - gutter * (rows - 1)) / rows);
  const bounds = Array.from({ length: paneCount }, (_, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = column === 0 ? 0 : Math.round(columnWidths[0] + gutter);
    const y = Math.round(appBar + row * (cellHeight + gutter) + toolbar);
    return {
      x,
      y,
      width: Math.max(1, Math.floor(columnWidths[column] ?? availableWidth)),
      height: Math.max(80, Math.floor(cellHeight - toolbar)),
    };
  });

  return { columns, rows, ratio, columnWidths, bounds };
}

/**
 * Computes native WebContentsView bounds for the "Side Panel + Dynamic Stage"
 * architecture: one pinned chat pane on the left, and a dynamic stage on the
 * right with a tab strip + 1x / 2x / 2x2 visible slots. Off-stage panes receive
 * zero bounds so their WebContents stay alive without overlapping visible panes.
 */
export function calculateStageViewLayout({
  width,
  height,
  pinnedPaneId = null,
  stagePaneIds = [],
  stageMode = '1x',
  maximizedPaneId = null,
  splitRatio = 0.36,
  appBarHeight = 48,
  stageStripHeight = 36,
  paneToolbarHeight = 64,
  statusHeight = 28,
  gap = 8,
} = {}) {
  const viewWidth = finiteNumber(width, 'width', { min: 1 });
  const viewHeight = finiteNumber(height, 'height', { min: 1 });
  const appBar = finiteNumber(appBarHeight, 'app_bar_height');
  const strip = finiteNumber(stageStripHeight, 'stage_strip_height');
  const toolbar = finiteNumber(paneToolbarHeight, 'pane_toolbar_height');
  const status = finiteNumber(statusHeight, 'status_height');
  const gutter = finiteNumber(gap, 'gap');

  const ratio = normalizePaneSplitRatio(splitRatio);
  const mode = normalizeStageMode(stageMode);
  const slotCapacity = stageSlotCapacity(mode);
  const stageIds = Array.isArray(stagePaneIds) ? stagePaneIds.filter(Boolean) : [];
  const hasPinned = Boolean(pinnedPaneId);
  const hasStage = stageIds.length > 0;

  const totalHeight = Math.max(120, viewHeight - appBar - status);
  const boundsById = Object.create(null);

  const allStageLayoutIds = [...(hasPinned ? [pinnedPaneId] : []), ...stageIds];
  const resolvedMaximized = maximizedPaneId && allStageLayoutIds.includes(maximizedPaneId)
    ? maximizedPaneId
    : null;

  if (resolvedMaximized) {
    const stageTop = appBar + strip;
    const stageContentHeight = Math.max(120, totalHeight - strip);
    for (const paneId of allStageLayoutIds) {
      if (paneId === resolvedMaximized) {
        boundsById[paneId] = {
          x: 0,
          y: Math.round(stageTop + toolbar),
          width: Math.max(1, Math.floor(viewWidth)),
          height: Math.max(80, Math.floor(stageContentHeight - toolbar)),
        };
      } else {
        boundsById[paneId] = { x: 0, y: Math.round(appBar), width: 0, height: 0 };
      }
    }
    return {
      layoutMode: 'stage',
      stageMode: mode,
      ratio,
      pinnedPaneId: hasPinned ? pinnedPaneId : null,
      maximizedPaneId: resolvedMaximized,
      visibleStageIds: [resolvedMaximized],
      hiddenStageIds: allStageLayoutIds.filter(id => id !== resolvedMaximized),
      sideWidth: 0,
      stageWidth: Math.floor(viewWidth),
      stageColumns: 1,
      stageRows: 1,
      boundsById,
    };
  }

  if (!hasPinned && !hasStage) {
    return {
      layoutMode: 'stage',
      stageMode: mode,
      ratio,
      pinnedPaneId: null,
      visibleStageIds: [],
      hiddenStageIds: [],
      sideWidth: 0,
      stageWidth: viewWidth,
      stageColumns: 1,
      stageRows: 1,
      boundsById,
    };
  }

  let sideWidth = 0;
  let stageX = 0;
  let stageWidth = viewWidth;

  if (hasPinned && hasStage) {
    const available = Math.max(2, Math.floor(viewWidth - gutter));
    sideWidth = Math.min(available - 1, Math.max(1, Math.floor(available * ratio)));
    stageWidth = available - sideWidth;
    stageX = sideWidth + gutter;
  } else if (hasPinned) {
    sideWidth = Math.floor(viewWidth);
    stageWidth = 0;
  }

  if (hasPinned) {
    boundsById[pinnedPaneId] = {
      x: 0,
      y: Math.round(appBar + toolbar),
      width: Math.max(1, sideWidth),
      height: Math.max(80, Math.floor(totalHeight - toolbar)),
    };
  }

  const visibleStageIds = stageIds.slice(0, slotCapacity);
  const hiddenStageIds = stageIds.slice(slotCapacity);

  const visibleCount = visibleStageIds.length;
  const stageColumns = visibleCount <= 1 ? 1 : 2;
  const stageRows = visibleCount <= 2 ? 1 : 2;
  const stageTop = appBar + strip;
  const stageContentHeight = Math.max(120, totalHeight - strip);
  const innerWidth = Math.max(stageColumns, Math.floor(stageWidth - gutter * (stageColumns - 1)));
  const colWidth = Math.max(1, Math.floor(innerWidth / stageColumns));
  const lastColWidth = Math.max(1, innerWidth - colWidth * (stageColumns - 1));
  const rowHeight = Math.max(1, (stageContentHeight - gutter * (stageRows - 1)) / stageRows);

  visibleStageIds.forEach((paneId, index) => {
    const col = index % stageColumns;
    const row = Math.floor(index / stageColumns);
    const x = Math.round(stageX + col * (colWidth + gutter));
    const y = Math.round(stageTop + row * (rowHeight + gutter) + toolbar);
    const cellW = col === stageColumns - 1 ? lastColWidth : colWidth;
    boundsById[paneId] = {
      x,
      y,
      width: Math.max(1, cellW),
      height: Math.max(80, Math.floor(rowHeight - toolbar)),
    };
  });

  for (const hiddenId of hiddenStageIds) {
    boundsById[hiddenId] = { x: 0, y: Math.round(appBar), width: 0, height: 0 };
  }

  return {
    layoutMode: 'stage',
    stageMode: mode,
    ratio,
    pinnedPaneId: hasPinned ? pinnedPaneId : null,
    maximizedPaneId: null,
    visibleStageIds,
    hiddenStageIds,
    sideWidth,
    stageWidth,
    stageColumns,
    stageRows,
    boundsById,
  };
}
