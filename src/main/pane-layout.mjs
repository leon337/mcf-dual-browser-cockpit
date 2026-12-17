const finiteNumber = (value, name, { min = 0 } = {}) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min) {
    throw new RangeError(`invalid_${name}`);
  }
  return number;
};

export const STAGE_MODES = Object.freeze(['1x', '2x', '2x2', '3x2', '3x3']);

// Grade shapes (columns x rows) per stage mode. '3x2' = 3 columns, 2 rows.
export const STAGE_GRID_SHAPES = Object.freeze({
  '1x': Object.freeze({ columns: 1, rows: 1 }),
  '2x': Object.freeze({ columns: 2, rows: 1 }),
  '2x2': Object.freeze({ columns: 2, rows: 2 }),
  '3x2': Object.freeze({ columns: 3, rows: 2 }),
  '3x3': Object.freeze({ columns: 3, rows: 3 }),
});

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

/**
 * Window minimum size clamped to the display work area. A fixed 900px
 * minimum wider than a portrait display's logical width makes the window
 * manager refuse to maximize, so the minimum must never exceed the area
 * the window has to fit into.
 */
export function windowMinimumSize(workArea, preferred = { width: 900, height: 620 }) {
  const areaWidth = Number(workArea?.width);
  const areaHeight = Number(workArea?.height);
  // Cap at 75% of the area: a minimum equal to the full portrait width
  // still blocks the window manager from maximizing into that area.
  return {
    width: Math.max(320, Math.min(preferred.width,
      Number.isFinite(areaWidth) && areaWidth > 0
        ? Math.floor(areaWidth * 0.75) : preferred.width)),
    height: Math.max(320, Math.min(preferred.height,
      Number.isFinite(areaHeight) && areaHeight > 0
        ? Math.floor(areaHeight * 0.75) : preferred.height)),
  };
}

export function normalizeStageMode(value = '1x') {
  const mode = String(value || '1x').trim().toLowerCase();
  return STAGE_MODES.includes(mode) ? mode : '1x';
}

export function stageSlotCapacity(stageMode = '1x') {
  const shape = STAGE_GRID_SHAPES[normalizeStageMode(stageMode)];
  return shape.columns * shape.rows;
}

/**
 * Actual grid shape for a mode with `visibleCount` panes on stage: fewer
 * panes than the grade capacity shrink the grid (e.g. 2 panes in 3x3 use
 * 2 columns x 1 row) instead of leaving empty cells.
 */
export function stageGridShape(stageMode = '1x', visibleCount = 0, portrait = false) {
  const base = STAGE_GRID_SHAPES[normalizeStageMode(stageMode)];
  // Portrait displays transpose wide grades (3x2 -> 2 columns x 3 rows,
  // 2x -> stacked) so panes keep usable width instead of squeezing.
  const shape = portrait && base.columns > base.rows
    ? { columns: base.rows, rows: base.columns }
    : base;
  const count = Number.isInteger(visibleCount) && visibleCount > 0 ? visibleCount : 0;
  if (count <= 1) return { columns: 1, rows: 1 };
  const columns = Math.min(shape.columns, count);
  const rows = Math.min(shape.rows, Math.ceil(count / columns));
  return { columns, rows };
}

// Smallest share a grid column/row may take while dragging a divider.
export const GRID_MIN_PROPORTION = 0.12;

/**
 * Normalizes divider proportions for `count` tracks: positive finite
 * weights, each at least GRID_MIN_PROPORTION, summing to 1. Invalid input
 * falls back to equal shares.
 */
export function normalizeGridProportions(values, count) {
  const tracks = Number.isInteger(count) && count > 0 ? count : 1;
  if (tracks === 1) return [1];
  const raw = Array.isArray(values) ? values : [];
  const weights = Array.from({ length: tracks }, (_, index) => {
    const value = Number(raw[index]);
    return Number.isFinite(value) && value > 0 ? value : 1 / tracks;
  });
  const total = weights.reduce((sum, value) => sum + value, 0);
  let proportions = weights.map(value => value / total);
  // Water-filling: pin tracks below the minimum, redistribute the rest.
  const min = Math.min(GRID_MIN_PROPORTION, 1 / tracks);
  for (let pass = 0; pass < tracks; pass += 1) {
    const below = proportions.map((value, index) => (value < min ? index : -1))
      .filter(index => index >= 0);
    if (!below.length) break;
    const pinned = new Set(below);
    const restTotal = proportions.reduce(
      (sum, value, index) => (pinned.has(index) ? sum : sum + value), 0);
    const restShare = 1 - min * below.length;
    proportions = proportions.map((value, index) => (pinned.has(index)
      ? min
      : (restTotal > 0 ? (value / restTotal) * restShare : restShare / (tracks - below.length))));
  }
  const drift = 1 - proportions.reduce((sum, value) => sum + value, 0);
  proportions[tracks - 1] += drift;
  return proportions;
}

export function defaultStageGridProportions() {
  const result = {};
  for (const mode of STAGE_MODES) {
    const shape = STAGE_GRID_SHAPES[mode];
    result[mode] = {
      columns: normalizeGridProportions(null, shape.columns),
      rows: normalizeGridProportions(null, shape.rows),
    };
  }
  return result;
}

/** Normalizes the persisted per-grade divider proportions object. */
export function normalizeStageGridProportions(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const result = {};
  for (const mode of STAGE_MODES) {
    const shape = STAGE_GRID_SHAPES[mode];
    const entry = source[mode] && typeof source[mode] === 'object' ? source[mode] : {};
    result[mode] = {
      columns: normalizeGridProportions(entry.columns, shape.columns),
      rows: normalizeGridProportions(entry.rows, shape.rows),
    };
  }
  return result;
}

/**
 * Moves the divider between track `index` and `index + 1` by
 * `deltaFraction` of the whole grid, clamped so both neighbours keep at
 * least GRID_MIN_PROPORTION. Returns a new proportions array.
 */
export function adjustGridProportions(values, index, deltaFraction) {
  const proportions = normalizeGridProportions(values, Array.isArray(values) ? values.length : 0);
  const at = Number(index);
  const delta = Number(deltaFraction);
  if (!Number.isInteger(at) || at < 0 || at >= proportions.length - 1
      || !Number.isFinite(delta)) {
    return proportions;
  }
  const pair = proportions[at] + proportions[at + 1];
  const min = Math.min(GRID_MIN_PROPORTION, pair / 2);
  const next = Math.min(pair - min, Math.max(min, proportions[at] + delta));
  proportions[at] = next;
  proportions[at + 1] = pair - next;
  return proportions;
}

function usedProportions(values, shapeCount, usedCount) {
  const full = normalizeGridProportions(values, shapeCount);
  if (usedCount >= shapeCount) return full;
  const sliced = full.slice(0, usedCount);
  const total = sliced.reduce((sum, value) => sum + value, 0);
  return total > 0 ? sliced.map(value => value / total) : sliced.map(() => 1 / usedCount);
}

function trackSizes(proportions, available) {
  const sizes = proportions.map(value => Math.max(1, Math.floor(available * value)));
  const rest = available - sizes.slice(0, -1).reduce((sum, value) => sum + value, 0);
  sizes[sizes.length - 1] = Math.max(1, rest);
  return sizes;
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
 * right with a tab strip + 1x / 2x / 2x2 / 3x2 / 3x3 visible slots. Off-stage panes receive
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
  gridProportions = null,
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
  const portrait = viewHeight > viewWidth;
  const { columns: stageColumns, rows: stageRows } = stageGridShape(mode, visibleCount, portrait);
  const stageTop = appBar + strip;
  const stageContentHeight = Math.max(120, totalHeight - strip);
  const baseShape = STAGE_GRID_SHAPES[mode];
  const transposed = portrait && baseShape.columns > baseShape.rows;
  const shape = transposed
    ? { columns: baseShape.rows, rows: baseShape.columns }
    : baseShape;
  const columnProportions = usedProportions(
    transposed ? gridProportions?.rows : gridProportions?.columns,
    shape.columns, stageColumns);
  const rowProportions = usedProportions(
    transposed ? gridProportions?.columns : gridProportions?.rows,
    shape.rows, stageRows);
  const innerWidth = Math.max(stageColumns, Math.floor(stageWidth - gutter * (stageColumns - 1)));
  const columnWidths = trackSizes(columnProportions, innerWidth);
  const innerHeight = Math.max(stageRows,
    Math.floor(stageContentHeight - gutter * (stageRows - 1)));
  const rowHeights = trackSizes(rowProportions, innerHeight);
  const columnOffsets = columnWidths.map((_, col) => stageX
    + columnWidths.slice(0, col).reduce((sum, value) => sum + value, 0) + gutter * col);
  const rowOffsets = rowHeights.map((_, row) => stageTop
    + rowHeights.slice(0, row).reduce((sum, value) => sum + value, 0) + gutter * row);

  visibleStageIds.forEach((paneId, index) => {
    const col = index % stageColumns;
    const row = Math.floor(index / stageColumns);
    boundsById[paneId] = {
      x: Math.round(columnOffsets[col]),
      y: Math.round(rowOffsets[row] + toolbar),
      width: Math.max(1, columnWidths[col]),
      height: Math.max(80, Math.floor(rowHeights[row] - toolbar)),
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
    columnProportions,
    rowProportions,
    columnWidths,
    rowHeights,
    boundsById,
  };
}
