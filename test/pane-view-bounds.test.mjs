import test from 'node:test';
import assert from 'node:assert/strict';
import { calculatePaneViewLayout } from '../src/main/pane-layout.mjs';
import { applyPaneViewBounds } from '../src/main/pane-view-bounds.mjs';

function makeHarness({
  size = [1200, 900],
  minimized = false,
  visible = true,
  destroyed = false,
  panes = ['chat', 'workspace'],
} = {}) {
  const calls = new Map();
  const views = new Map(panes.map(id => {
    const state = {
      bounds: { x: 11, y: 22, width: 333, height: 444 },
      webContents: { isDestroyed: () => false },
      setBounds(next) {
        this.bounds = { ...next };
        calls.set(id, (calls.get(id) || 0) + 1);
      },
    };
    return [id, state];
  }));
  let sizeReads = 0;
  const window = {
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    isVisible: () => visible,
    getContentSize: () => {
      sizeReads += 1;
      if (size instanceof Error) throw size;
      return size;
    },
  };
  return {
    window, views, calls, panes: panes.map(id => ({ id })),
    get sizeReads() { return sizeReads; },
  };
}

test('strict pure layout calculator still rejects invalid width', () => {
  assert.throws(() => calculatePaneViewLayout({
    width: 0, height: 900, paneCount: 2,
  }), /invalid_width/);
});

test('invalid native content width defers without changing the last valid pane bounds', () => {
  const harness = makeHarness({ size: [0, 900] });
  const before = [...harness.views].map(([id, view]) => [id, { ...view.bounds }]);

  const result = applyPaneViewBounds({
    window: harness.window,
    panes: harness.panes,
    paneViews: harness.views,
  });

  assert.equal(result.status, 'deferred');
  assert.equal(result.reason, 'invalid_content_size');
  assert.deepEqual([...harness.views].map(([id, view]) => [id, view.bounds]), before);
  assert.equal(harness.calls.size, 0);
});

test('invalid height, NaN and infinite width all defer without mutating views', () => {
  for (const size of [[1200, 0], [Number.NaN, 900], [Number.POSITIVE_INFINITY, 900]]) {
    const harness = makeHarness({ size });
    const result = applyPaneViewBounds({
      window: harness.window,
      panes: harness.panes,
      paneViews: harness.views,
    });
    assert.equal(result.status, 'deferred');
    assert.equal(result.reason, 'invalid_content_size');
    assert.equal(harness.calls.size, 0);
  }
});

test('content-size read failure is contained at the Electron boundary', () => {
  const harness = makeHarness({ size: new Error('native window not ready') });
  const result = applyPaneViewBounds({
    window: harness.window,
    panes: harness.panes,
    paneViews: harness.views,
  });
  assert.equal(result.status, 'deferred');
  assert.equal(result.reason, 'content_size_unavailable');
  assert.equal(harness.calls.size, 0);
});

test('hidden startup defers until BrowserWindow is shown, then applies valid bounds', () => {
  const harness = makeHarness({ visible: false });
  const first = applyPaneViewBounds({
    window: harness.window, panes: harness.panes, paneViews: harness.views,
  });
  assert.equal(first.status, 'deferred');
  assert.equal(first.reason, 'window_not_visible');
  assert.equal(harness.sizeReads, 0);
  assert.equal(harness.calls.size, 0);

  harness.window.isVisible = () => true;
  const second = applyPaneViewBounds({
    window: harness.window, panes: harness.panes, paneViews: harness.views,
  });
  assert.equal(second.status, 'applied');
  assert.equal(harness.calls.size, 2);
});

test('minimized window defers without querying size or changing native bounds', () => {
  const harness = makeHarness({ minimized: true, size: [0, 0] });
  const result = applyPaneViewBounds({
    window: harness.window,
    panes: harness.panes,
    paneViews: harness.views,
  });
  assert.equal(result.status, 'deferred');
  assert.equal(result.reason, 'window_minimized');
  assert.equal(harness.sizeReads, 0);
  assert.equal(harness.calls.size, 0);
});

test('restored window applies a fresh layout after an earlier deferred update', () => {
  const harness = makeHarness({ minimized: true });
  const first = applyPaneViewBounds({
    window: harness.window, panes: harness.panes, paneViews: harness.views,
    splitRatio: 0.65,
  });
  assert.equal(first.status, 'deferred');
  assert.equal(harness.calls.size, 0);

  harness.window.isMinimized = () => false;
  const second = applyPaneViewBounds({
    window: harness.window, panes: harness.panes, paneViews: harness.views,
    splitRatio: 0.65,
  });
  assert.equal(second.status, 'applied');
  assert.equal(second.columnWidths[0], 774);
  assert.equal(harness.views.get('chat').bounds.width, 774);
  assert.equal(harness.views.get('workspace').bounds.width, 418);
  assert.equal(harness.calls.get('chat'), 1);
  assert.equal(harness.calls.get('workspace'), 1);
});

test('Control Center hides provider views without reading invalid content dimensions', () => {
  const harness = makeHarness({ size: [0, 0] });
  const result = applyPaneViewBounds({
    window: harness.window,
    panes: harness.panes,
    paneViews: harness.views,
    displayMode: 'control-center',
  });
  assert.equal(result.status, 'hidden');
  assert.equal(harness.sizeReads, 0);
  for (const view of harness.views.values()) {
    assert.deepEqual(view.bounds, { x: 0, y: 48, width: 0, height: 0 });
  }
});

test('four panes preserve the configured ratios and consume the complete width', () => {
  for (const ratio of [0.5, 0.65, 0.35]) {
    const harness = makeHarness({
      panes: ['chat', 'workspace', 'pane-three', 'pane-four'],
    });
    const result = applyPaneViewBounds({
      window: harness.window,
      panes: harness.panes,
      paneViews: harness.views,
      splitRatio: ratio,
    });
    assert.equal(result.status, 'applied');
    assert.equal(result.rows, 2);
    assert.equal(result.columns, 2);
    assert.equal(harness.views.get('workspace').bounds.x
      + harness.views.get('workspace').bounds.width, 1200);
    assert.equal(harness.views.get('pane-four').bounds.x
      + harness.views.get('pane-four').bounds.width, 1200);
  }
});

test('destroyed windows are ignored before accessing native dimensions', () => {
  const harness = makeHarness({ destroyed: true });
  const result = applyPaneViewBounds({
    window: harness.window, panes: harness.panes, paneViews: harness.views,
  });
  assert.equal(result.status, 'unavailable');
  assert.equal(harness.sizeReads, 0);
  assert.equal(harness.calls.size, 0);
});

test('stage layout mode hides off-stage views with 0x0 bounds while sizing pinned + visible stage panes', () => {
  const harness = makeHarness({
    size: [1400, 900],
    panes: ['chat', 'workspace', 'web-1', 'web-2'],
  });
  const result = applyPaneViewBounds({
    window: harness.window,
    panes: harness.panes,
    paneViews: harness.views,
    layoutMode: 'stage',
    stageMode: '2x',
    pinnedPaneId: 'chat',
    stagePaneIds: ['web-2', 'web-1', 'workspace'],
    splitRatio: 0.36,
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.pinnedPaneId, 'chat');
  assert.deepEqual(result.visibleStageIds, ['web-2', 'web-1']);
  assert.ok(harness.views.get('chat').bounds.width > 0);
  assert.ok(harness.views.get('web-2').bounds.width > 0);
  assert.ok(harness.views.get('web-1').bounds.width > 0);
  assert.equal(harness.views.get('workspace').bounds.width, 0);
  assert.equal(harness.views.get('workspace').bounds.height, 0);
});
