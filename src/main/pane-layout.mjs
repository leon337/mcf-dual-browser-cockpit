const finiteNumber = (value, name, { min = 0 } = {}) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min) {
    throw new RangeError(`invalid_${name}`);
  }
  return number;
};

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
