import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculatePaneViewLayout, calculateStageViewLayout, stageGridShape, windowMinimumSize,
} from '../src/main/pane-layout.mjs';

test('two panes use the configured 65/35 split and fill the available width', () => {
  const layout = calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: 2, splitRatio: 0.65,
  });

  assert.equal(layout.columns, 2);
  assert.deepEqual(layout.columnWidths, [774, 418]);
  assert.deepEqual(layout.bounds, [
    { x: 0, y: 112, width: 774, height: 760 },
    { x: 782, y: 112, width: 418, height: 760 },
  ]);
  assert.equal(layout.bounds[1].x + layout.bounds[1].width, 1200);
});

test('two panes use the configured 35/65 split', () => {
  const layout = calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: 2, splitRatio: 0.35,
  });

  assert.deepEqual(layout.columnWidths, [417, 775]);
  assert.equal(layout.bounds[1].x, 425);
  assert.equal(layout.bounds[1].width, 775);
  assert.equal(layout.bounds[1].x + layout.bounds[1].width, 1200);
});

test('balanced layout remains 50/50', () => {
  const layout = calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: 2, splitRatio: 0.5,
  });
  assert.deepEqual(layout.columnWidths, [596, 596]);
});

test('one pane occupies the complete width', () => {
  const layout = calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: 1, splitRatio: 0.65,
  });
  assert.equal(layout.columns, 1);
  assert.deepEqual(layout.columnWidths, [1200]);
  assert.deepEqual(layout.bounds[0], {
    x: 0, y: 112, width: 1200, height: 760,
  });
});

test('four panes retain two rows and the configured width ratio', () => {
  const layout = calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: 4, splitRatio: 0.65,
  });
  assert.equal(layout.columns, 2);
  assert.equal(layout.rows, 2);
  assert.deepEqual(layout.columnWidths, [774, 418]);
  assert.deepEqual(layout.bounds.map(({ x, y, width }) => ({ x, y, width })), [
    { x: 0, y: 112, width: 774 },
    { x: 782, y: 112, width: 418 },
    { x: 0, y: 528, width: 774 },
    { x: 782, y: 528, width: 418 },
  ]);
});

test('split ratio is clamped to the supported range', () => {
  const narrow = calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: 2, splitRatio: 0.1,
  });
  const wide = calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: 2, splitRatio: 0.9,
  });
  assert.equal(narrow.ratio, 0.28);
  assert.equal(wide.ratio, 0.72);
});

test('invalid dimensions or pane counts fail closed', () => {
  assert.throws(() => calculatePaneViewLayout({
    width: 0, height: 900, paneCount: 2,
  }), /invalid_width/);
  assert.throws(() => calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: -1,
  }), /invalid_pane_count/);
  assert.throws(() => calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: 1.5,
  }), /invalid_pane_count/);
});

test('zero registered panes produce no view bounds', () => {
  const layout = calculatePaneViewLayout({
    width: 1200, height: 900, paneCount: 0,
  });
  assert.deepEqual(layout.bounds, []);
  assert.equal(layout.columns, 1);
  assert.equal(layout.rows, 1);
});

test('stage layout keeps pinned side panel fixed and places 1x, 2x, 2x2 panes on the right stage', () => {
  const stagePaneIds = ['web-2', 'web-1', 'workspace', 'web-3', 'web-4'];
  const l1 = calculateStageViewLayout({
    width: 1400, height: 900, pinnedPaneId: 'chat', stageMode: '1x',
    stagePaneIds,
  });
  assert.equal(l1.pinnedPaneId, 'chat');
  assert.deepEqual(l1.visibleStageIds, ['web-2']);
  assert.equal(l1.boundsById.chat.x, 0);
  assert.ok(l1.boundsById['web-2'].width > 0);
  assert.equal(l1.boundsById['web-1'].width, 0);
  assert.equal(l1.boundsById.workspace.width, 0);

  const l2 = calculateStageViewLayout({
    width: 1400, height: 900, pinnedPaneId: 'chat', stageMode: '2x',
    stagePaneIds,
  });
  assert.deepEqual(l2.visibleStageIds, ['web-2', 'web-1']);
  assert.ok(l2.boundsById['web-2'].width > 0);
  assert.ok(l2.boundsById['web-1'].width > 0);
  assert.equal(l2.boundsById['web-1'].x + l2.boundsById['web-1'].width, 1400);
  assert.equal(l2.boundsById.workspace.width, 0);

  const l4 = calculateStageViewLayout({
    width: 1400, height: 900, pinnedPaneId: 'chat', stageMode: '2x2',
    stagePaneIds,
  });
  assert.deepEqual(l4.visibleStageIds, ['web-2', 'web-1', 'workspace', 'web-3']);
  assert.ok(l4.boundsById['web-3'].width > 0);
  assert.equal(l4.boundsById['web-4'].width, 0);

  const lMax = calculateStageViewLayout({
    width: 1400, height: 900, pinnedPaneId: 'chat', stageMode: '2x2',
    maximizedPaneId: 'web-2',
    stagePaneIds,
  });
  assert.equal(lMax.maximizedPaneId, 'web-2');
  assert.deepEqual(lMax.visibleStageIds, ['web-2']);
  assert.equal(lMax.boundsById['web-2'].x, 0);
  assert.equal(lMax.boundsById['web-2'].width, 1400);
  assert.equal(lMax.boundsById.chat.width, 0);
  assert.equal(lMax.boundsById['web-1'].width, 0);
});

test('portrait display transposes wide grades so panes keep usable width', () => {
  assert.deepEqual(stageGridShape('3x2', 6, true), { columns: 2, rows: 3 });
  assert.deepEqual(stageGridShape('2x', 2, true), { columns: 1, rows: 2 });
  assert.deepEqual(stageGridShape('3x3', 9, true), { columns: 3, rows: 3 });
  assert.deepEqual(stageGridShape('3x2', 6, false), { columns: 3, rows: 2 });

  const layout = calculateStageViewLayout({
    width: 835, height: 1485, pinnedPaneId: null, stageMode: '3x2',
    stagePaneIds: ['a', 'b', 'c', 'd', 'e', 'f'],
  });
  assert.equal(layout.stageColumns, 2);
  assert.equal(layout.stageRows, 3);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
    const b = layout.boundsById[id];
    assert.ok(b.width > 300, id + ' width ' + b.width);
    assert.ok(b.x + b.width <= 835, id + ' overflow');
    assert.ok(b.y + b.height <= 1485, id + ' vertical overflow');
  }
});

test('window minimum size never exceeds the display work area', () => {
  assert.deepEqual(windowMinimumSize({ width: 864, height: 1504 }), { width: 648, height: 620 });
  assert.deepEqual(windowMinimumSize({ width: 1920, height: 1040 }), { width: 900, height: 620 });
  assert.deepEqual(windowMinimumSize(null), { width: 900, height: 620 });
});
