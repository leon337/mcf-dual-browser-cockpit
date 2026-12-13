import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedNavigationUrl,
  isAllowedPopupUrl,
  windowOpenDecision,
} from '../src/main/window-open-policy.mjs';

test('OAuth popups that start as about:blank are allowed', () => {
  assert.equal(isAllowedPopupUrl('about:blank'), true);
  const decision = windowOpenDecision('about:blank', 'persist:mcf-resgate');
  assert.equal(decision.action, 'allow');
  assert.equal(
    decision.overrideBrowserWindowOptions.webPreferences.partition,
    'persist:mcf-resgate',
  );
  assert.equal(decision.overrideBrowserWindowOptions.webPreferences.sandbox, true);
  assert.equal(decision.overrideBrowserWindowOptions.webPreferences.nodeIntegration, false);
});

test('http and https popups are allowed with the pane partition', () => {
  for (const url of ['https://accounts.google.com/o/oauth2/v2/auth', 'http://localhost:3000/cb']) {
    assert.equal(isAllowedPopupUrl(url), true, url);
    assert.equal(windowOpenDecision(url, 'persist:x').action, 'allow', url);
  }
});

test('external and dangerous protocols stay denied', () => {
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
    'blob:https://muse.ai/123',
    'mailto:someone@example.com',
    'about:config',
    'not a url',
    '',
  ]) {
    assert.equal(isAllowedPopupUrl(url), false, url);
    assert.equal(windowOpenDecision(url, 'persist:x').action, 'deny', url);
  }
});

test('navigation policy matches popup policy', () => {
  assert.equal(isAllowedNavigationUrl('about:blank'), true);
  assert.equal(isAllowedNavigationUrl('https://github.com/login/oauth/authorize'), true);
  assert.equal(isAllowedNavigationUrl('file:///home/leo/secret'), false);
});
