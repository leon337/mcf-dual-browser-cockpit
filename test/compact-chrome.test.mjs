import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHROME_LAYOUTS, chromeLayoutFor, calculateStageViewLayout } from '../src/main/pane-layout.mjs';
import {
  DEFAULT_CONTROL_SETTINGS,
  normalizeControlSettings,
  validateControlSettings,
} from '../src/main/control-settings.mjs';

const html = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const renderer = readFileSync(new URL('../src/renderer/renderer.js', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
const main = readFileSync(new URL('../src/main/main.mjs', import.meta.url), 'utf8');

test('compact chrome budget is 64px, classic stays 176px', () => {
  assert.deepEqual({ ...CHROME_LAYOUTS.compact }, {
    appBarHeight: 36, stageStripHeight: 0, paneToolbarHeight: 28, statusHeight: 0,
  });
  assert.equal(chromeLayoutFor(true).totalChromeHeight, 64);
  assert.equal(chromeLayoutFor(false).totalChromeHeight, 176);
  assert.equal(chromeLayoutFor(undefined).totalChromeHeight, 64);
});

test('compact layout gives the stage pane the reclaimed height', () => {
  const base = {
    width: 1536, height: 807, pinnedPaneId: 'chat',
    stagePaneIds: ['carlos'], stageMode: '1x', splitRatio: 0.36,
  };
  const classic = calculateStageViewLayout({ ...base, ...chromeLayoutFor(false) });
  const compact = calculateStageViewLayout({ ...base, ...chromeLayoutFor(true) });
  assert.equal(classic.boundsById.carlos.y, 48 + 36 + 64);
  assert.equal(compact.boundsById.carlos.y, 36 + 28);
  assert.equal(compact.boundsById.carlos.height - classic.boundsById.carlos.height, 112);
  assert.equal(compact.boundsById.chat.y, 36 + 28);
});

test('compactChrome defaults on, is reversible and validated', () => {
  assert.equal(DEFAULT_CONTROL_SETTINGS.compactChrome, true);
  assert.equal(normalizeControlSettings({}).compactChrome, true);
  assert.equal(normalizeControlSettings({ compactChrome: false }).compactChrome, false);
  assert.equal(normalizeControlSettings({ compactChrome: 'yes' }).compactChrome, true);
  const ok = validateControlSettings({ ...DEFAULT_CONTROL_SETTINGS, compactChrome: false });
  assert.equal(ok.ok, true);
  assert.equal(ok.settings.compactChrome, false);
  assert.equal(
    validateControlSettings({ ...DEFAULT_CONTROL_SETTINGS, compactChrome: 'no' }).error,
    'compactChrome_must_be_boolean',
  );
});

test('single top bar carries agent chips, palette, grid modes and icons', () => {
  assert.match(html, /id="agentChips"/);
  assert.match(html, /id="paletteButton"[^>]*Ctrl\+K/);
  assert.match(html, /id="commandPalette"/);
  assert.match(html, /id="settingsCompactChrome"/);
  // stage mode buttons live in the appbar, not the (compact-hidden) strip
  const appbar = html.slice(html.indexOf('<header class="appbar">'), html.indexOf('</header>'));
  assert.match(appbar, /data-stage-mode="2x2"/);
  assert.match(appbar, /id="takeoverButton"/);
  assert.match(appbar, /id="pauseBridgeButton"/);
  assert.match(appbar, /id="bridgeButton"/);
});

test('renderer wires chips, menu, palette, keys and suspended resume', () => {
  assert.match(renderer, /renderAgentChips/);
  assert.match(renderer, /data-menu-pane/);
  assert.match(renderer, /menu-open/);
  assert.match(renderer, /openPalette/);
  assert.match(renderer, /\[1-9\]/);
  assert.match(renderer, /pane-resume/);
  assert.match(renderer, /applyCompactChrome/);
  // palette hides native views while open, restores on close
  assert.match(renderer, /setMode\('control-center'\)/);
  assert.match(renderer, /setMode\('cockpit'\)/);
});

test('compact CSS hides address bar strip, tabs and statusbar', () => {
  assert.match(styles, /body\.compact-chrome \.appbar \{ height: 36px/);
  assert.match(styles, /body\.compact-chrome \.pane-toolbar \{ height: 28px/);
  assert.match(styles, /body\.compact-chrome \.nav-row \{ display: none; \}/);
  assert.match(styles, /body\.compact-chrome \.stage-strip \{ display: none; \}/);
  assert.match(styles, /body\.compact-chrome \.cockpit-workspace \{ height: calc\(100vh - 36px\); \}/);
});

test('main derives bounds from the flag and forwards pane shortcuts', () => {
  assert.match(main, /chromeLayoutFor\(controlSettings\.compactChrome !== false\)/);
  assert.match(main, /before-input-event/);
  assert.match(main, /pane: 'shortcut'/);
});
