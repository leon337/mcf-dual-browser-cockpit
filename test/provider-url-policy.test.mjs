import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isProviderUrl, normalizeProviderUrl } from '../src/main/provider-url-policy.mjs';

const GEMINI_HOME = 'https://gemini.google.com/app';
const CHATGPT_HOME = 'https://chatgpt.com/';

test('gemini pane rejects a restored ChatGPT conversation', () => {
  assert.equal(
    normalizeProviderUrl('https://chatgpt.com/c/abc', 'gemini', GEMINI_HOME),
    GEMINI_HOME,
  );
});

test('gemini pane keeps its own URLs', () => {
  assert.equal(normalizeProviderUrl(GEMINI_HOME, 'gemini', GEMINI_HOME), GEMINI_HOME);
  assert.equal(isProviderUrl('gemini', 'https://accounts.google.com/signin'), true);
});

test('chatgpt pane rejects a restored Gemini URL', () => {
  assert.equal(normalizeProviderUrl(GEMINI_HOME, 'chatgpt', CHATGPT_HOME), CHATGPT_HOME);
  assert.equal(
    normalizeProviderUrl('https://chatgpt.com/c/abc', 'chatgpt', CHATGPT_HOME),
    'https://chatgpt.com/c/abc',
  );
});

test('web panes accept any http(s) URL and reject other schemes', () => {
  assert.equal(normalizeProviderUrl('http://127.0.0.1:8905/', 'web', CHATGPT_HOME), 'http://127.0.0.1:8905/');
  assert.equal(normalizeProviderUrl('file:///etc/passwd', 'web', CHATGPT_HOME), CHATGPT_HOME);
  assert.equal(normalizeProviderUrl(null, 'gemini', GEMINI_HOME), GEMINI_HOME);
});
