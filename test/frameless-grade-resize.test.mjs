import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  STAGE_MODES,
  normalizeStageMode,
  stageSlotCapacity,
  stageGridShape,
  normalizeGridProportions,
  normalizeStageGridProportions,
  adjustGridProportions,
  calculateStageViewLayout,
  GRID_MIN_PROPORTION,
} from '../src/main/pane-layout.mjs';
import { applyPaneViewBounds } from '../src/main/pane-view-bounds.mjs';
import { stageCapacity } from '../src/main/pane-suspension.mjs';
import {
  DEFAULT_CONTROL_SETTINGS,
  normalizeControlSettings,
  validateControlSettings,
} from '../src/main/control-settings.mjs';
import {
  clampZoomFactor,
  nextZoomFactor,
  zoomActionForKey,
  normalizePaneZoomByProfile,
  ZOOM_MIN,
  ZOOM_MAX,
} from '../src/main/pane-zoom.mjs';

const html = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const renderer = readFileSync(new URL('../src/renderer/renderer.js', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
const main = readFileSync(new URL('../src/main/main.mjs', import.meta.url), 'utf8');
const preload = readFileSync(new URL('../src/preload/preload.cjs', import.meta.url), 'utf8');

const compact = { appBarHeight: 36, stageStripHeight: 0, paneToolbarHeight: 28, statusHeight: 0 };

test('grades 3x2 e 3x3 existem alem de 1x/2x/2x2/foco', () => {
  assert.deepEqual([...STAGE_MODES], ['1x', '2x', '2x2', '3x2', '3x3']);
  assert.equal(stageSlotCapacity('3x2'), 6);
  assert.equal(stageSlotCapacity('3x3'), 9);
  assert.equal(stageCapacity('3x2'), 6);
  assert.equal(stageCapacity('3x3'), 9);
  assert.equal(normalizeStageMode('3X3'), '3x3');
  assert.equal(normalizeStageMode('4x4'), '1x');
  assert.deepEqual(stageGridShape('3x3', 9), { columns: 3, rows: 3 });
  assert.deepEqual(stageGridShape('3x3', 6), { columns: 3, rows: 2 });
  assert.deepEqual(stageGridShape('3x2', 4), { columns: 3, rows: 2 });
  assert.deepEqual(stageGridShape('3x2', 2), { columns: 2, rows: 1 });
  assert.deepEqual(stageGridShape('2x2', 3), { columns: 2, rows: 2 });
  assert.deepEqual(stageGridShape('1x', 1), { columns: 1, rows: 1 });
});

test('layout 3x3 posiciona 9 celulas e 3x2 posiciona 6, sem buracos', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
  const l9 = calculateStageViewLayout({
    width: 1800, height: 1000, pinnedPaneId: 'chat', stageMode: '3x3',
    stagePaneIds: ids, splitRatio: 0.25, ...compact,
  });
  assert.deepEqual(l9.visibleStageIds, ids.slice(0, 9));
  assert.equal(l9.stageColumns, 3);
  assert.equal(l9.stageRows, 3);
  assert.equal(l9.boundsById.j.width, 0);
  // last column reaches the right edge, last row the bottom edge
  assert.equal(l9.boundsById.c.x + l9.boundsById.c.width, 1800);
  assert.equal(l9.boundsById.i.y + l9.boundsById.i.height, 1000);
  assert.ok(l9.boundsById.a.y === 64);

  const l6 = calculateStageViewLayout({
    width: 1800, height: 1000, pinnedPaneId: 'chat', stageMode: '3x2',
    stagePaneIds: ids, splitRatio: 0.25, ...compact,
  });
  assert.deepEqual(l6.visibleStageIds, ids.slice(0, 6));
  assert.equal(l6.stageRows, 2);
  assert.equal(l6.boundsById.f.x + l6.boundsById.f.width, 1800);
  assert.equal(l6.boundsById.f.y + l6.boundsById.f.height, 1000);
});

test('proporcoes das divisorias normalizam com minimo e somam 1', () => {
  const p = normalizeGridProportions([0.9, 0.05, 0.05], 3);
  assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(p.every(v => v >= GRID_MIN_PROPORTION - 1e-9));
  assert.deepEqual(normalizeGridProportions(null, 3), [1 / 3, 1 / 3, 1 / 3]);
  assert.deepEqual(normalizeGridProportions(['x', -1, Number.NaN], 2), [0.5, 0.5]);
  assert.deepEqual(normalizeGridProportions([5], 1), [1]);

  const all = normalizeStageGridProportions({
    '3x2': { columns: [0.6, 0.2, 0.2], rows: [0.8, 0.2] },
    lixo: { columns: [9] },
  });
  assert.deepEqual(Object.keys(all), [...STAGE_MODES]);
  assert.equal(all['3x2'].columns.length, 3);
  assert.ok(Math.abs(all['3x2'].rows[0] - 0.8) < 1e-9);
  assert.deepEqual(all['2x2'].columns, [0.5, 0.5]);
  assert.deepEqual(normalizeStageGridProportions(null)['3x3'].rows, [1 / 3, 1 / 3, 1 / 3]);
});

test('arrastar divisoria ajusta o par vizinho com limites saos', () => {
  const moved = adjustGridProportions([1 / 3, 1 / 3, 1 / 3], 0, 0.1);
  assert.ok(Math.abs(moved[0] - (1 / 3 + 0.1)) < 1e-9);
  assert.ok(Math.abs(moved[1] - (1 / 3 - 0.1)) < 1e-9);
  assert.equal(moved[2], 1 / 3);
  const clamped = adjustGridProportions([1 / 3, 1 / 3, 1 / 3], 0, 5);
  assert.ok(Math.abs(clamped[1] - GRID_MIN_PROPORTION) < 1e-9);
  const clampedBack = adjustGridProportions([0.5, 0.5], 0, -5);
  assert.ok(Math.abs(clampedBack[0] - GRID_MIN_PROPORTION) < 1e-9);
  assert.deepEqual(adjustGridProportions([0.5, 0.5], 5, 0.1), [0.5, 0.5]);
  assert.deepEqual(adjustGridProportions([0.5, 0.5], 0, Number.NaN), [0.5, 0.5]);
});

test('layout usa as proporcoes salvas da grade', () => {
  const layout = calculateStageViewLayout({
    width: 1600, height: 900, pinnedPaneId: 'chat', stageMode: '3x2',
    stagePaneIds: ['a', 'b', 'c', 'd', 'e', 'f'], splitRatio: 0.3, ...compact,
    gridProportions: { columns: [0.5, 0.3, 0.2], rows: [0.7, 0.3] },
  });
  assert.ok(layout.columnWidths[0] > layout.columnWidths[1]);
  assert.ok(layout.columnWidths[1] > layout.columnWidths[2]);
  assert.ok(layout.rowHeights[0] > layout.rowHeights[1] * 2);
  assert.equal(layout.boundsById.c.x + layout.boundsById.c.width, 1600);
  assert.equal(layout.boundsById.f.y + layout.boundsById.f.height, 900);
});

test('suspenso nao ocupa celula: proximo vivo preenche a grade', () => {
  const panes = [
    { id: 'chat' }, { id: 'a' }, { id: 'b', suspended: true },
    { id: 'c' }, { id: 'd' }, { id: 'e' },
  ];
  const views = new Map(panes.map(pane => [pane.id, {
    bounds: null,
    webContents: { isDestroyed: () => false },
    setBounds(next) { this.bounds = { ...next }; },
  }]));
  const result = applyPaneViewBounds({
    window: {
      isDestroyed: () => false, isMinimized: () => false,
      isVisible: () => true, getContentSize: () => [1600, 900],
    },
    panes, paneViews: views, layoutMode: 'stage', stageMode: '2x2',
    pinnedPaneId: 'chat', stagePaneIds: ['a', 'b', 'c', 'd', 'e'],
    splitRatio: 0.3, ...compact,
  });
  assert.equal(result.status, 'applied');
  assert.deepEqual(result.visibleStageIds, ['a', 'c', 'd', 'e']);
  assert.ok(views.get('e').bounds.width > 0);
  assert.equal(views.get('b').bounds.width, 0);
});

test('zoom por perfil: clamp, passos, teclas e persistencia normalizada', () => {
  assert.equal(clampZoomFactor(10), ZOOM_MAX);
  assert.equal(clampZoomFactor(0.01), ZOOM_MIN);
  assert.equal(clampZoomFactor('x'), 1);
  assert.equal(nextZoomFactor(1, 'in'), 1.1);
  assert.equal(nextZoomFactor(1, 'out'), 0.9);
  assert.equal(nextZoomFactor(2, 'in'), 2);
  assert.equal(nextZoomFactor(0.5, 'out'), 0.5);
  assert.equal(nextZoomFactor(1.5, 'reset'), 1);
  assert.equal(zoomActionForKey('+'), 'in');
  assert.equal(zoomActionForKey('='), 'in');
  assert.equal(zoomActionForKey('-'), 'out');
  assert.equal(zoomActionForKey('0'), 'reset');
  assert.equal(zoomActionForKey('k'), null);
  assert.deepEqual(
    normalizePaneZoomByProfile({ 'muse-emily': 1.25, 'chat-main': 1, 'BAD ID!': 1.5, x: 99 }),
    { 'muse-emily': 1.25, x: 2 });
  assert.deepEqual(normalizePaneZoomByProfile(null), {});
});

test('framelessWindow: default ligado, reversivel e validado', () => {
  assert.equal(DEFAULT_CONTROL_SETTINGS.framelessWindow, true);
  assert.equal(normalizeControlSettings({}).framelessWindow, true);
  assert.equal(normalizeControlSettings({ framelessWindow: false }).framelessWindow, false);
  assert.equal(normalizeControlSettings({ framelessWindow: 'yes' }).framelessWindow, true);
  const ok = validateControlSettings({ ...DEFAULT_CONTROL_SETTINGS, framelessWindow: false });
  assert.equal(ok.ok, true);
  assert.equal(ok.settings.framelessWindow, false);
  assert.equal(
    validateControlSettings({ ...DEFAULT_CONTROL_SETTINGS, framelessWindow: 'no' }).error,
    'framelessWindow_must_be_boolean');
});

test('janela frameless: frame condicional, botoes na barra, drag/no-drag', () => {
  assert.match(main, /frame: !appliedFramelessWindow/);
  assert.match(main, /resizable: true/);
  assert.match(main, /handleTrusted\('window:minimize'/);
  assert.match(main, /handleTrusted\('window:maximize-toggle'/);
  assert.match(main, /handleTrusted\('window:close'/);
  assert.match(main, /persistRuntimeState\(\); \} catch \{\}\n  mainWindow\.close\(\)/);
  const appbar = html.slice(html.indexOf('<header class="appbar">'), html.indexOf('</header>'));
  assert.match(appbar, /id="windowMinimize"/);
  assert.match(appbar, /id="windowMaximize"/);
  assert.match(appbar, /id="windowClose"/);
  assert.match(appbar, /data-stage-mode="3x2"/);
  assert.match(appbar, /data-stage-mode="3x3"/);
  assert.match(html, /id="settingsFramelessWindow"/);
  assert.match(html, /reiniciar o cockpit/);
  assert.match(styles, /body\.frameless \.appbar \{ -webkit-app-region: drag; \}/);
  assert.match(styles, /body\.frameless \.appbar button/);
  assert.match(styles, /-webkit-app-region: no-drag/);
  assert.match(styles, /body\.frameless \.window-controls/);
  assert.match(preload, /window:minimize/);
  assert.match(preload, /layout:set-grid-proportions/);
  assert.match(preload, /pane:zoom/);
});

test('renderer: divisorias, zoom no menu, grades e estado da janela', () => {
  assert.match(renderer, /buildDividers/);
  assert.match(renderer, /startDividerDrag/);
  assert.match(renderer, /resetCurrentGrade/);
  assert.match(renderer, /setGridProportions/);
  assert.match(renderer, /data-zoom-pane|dataset\.zoomPane/);
  assert.match(renderer, /Aumentar zoom do painel/);
  assert.match(renderer, /Diminuir zoom do painel/);
  assert.match(renderer, /Resetar zoom do painel/);
  assert.match(renderer, /Grade 3×2/);
  assert.match(renderer, /Grade 3×3/);
  assert.match(renderer, /applyWindowState/);
  assert.match(renderer, /suspended !== true/);
  assert.match(main, /setZoomFactor\(zoomForProfile\(profileId\)\)/);
  assert.match(main, /gridProportions: gridProportionsByMode/);
  assert.match(main, /paneZoomByProfile/);
});
