import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeFileName,
  normalizeNavigation,
  isTrustedMediaOrigin,
} from '../src/main/session-config.mjs';

test('sanitizeFileName strips forbidden filesystem characters and truncates', () => {
  assert.equal(sanitizeFileName('relatorio:2026/12*?.pdf'), 'relatorio_2026_12__.pdf');
  assert.equal(sanitizeFileName(''), 'download');
  assert.equal(sanitizeFileName('a'.repeat(300)).length, 180);
});

test('normalizeNavigation handles URLs, bare domains and search queries', () => {
  assert.equal(normalizeNavigation('https://chatgpt.com/'), 'https://chatgpt.com/');
  assert.equal(normalizeNavigation('example.com/docs'), 'https://example.com/docs');
  assert.equal(normalizeNavigation('como testar electron'), 'https://www.google.com/search?q=como%20testar%20electron');
  assert.equal(normalizeNavigation('javascript:alert(1)'), 'https://www.google.com/search?q=javascript%3Aalert(1)');
  assert.equal(normalizeNavigation('   '), null);
});

test('isTrustedMediaOrigin allows only trusted HTTPS origins', () => {
  assert.equal(isTrustedMediaOrigin('https://gemini.google.com/app'), true);
  assert.equal(isTrustedMediaOrigin('https://chatgpt.com/'), true);
  assert.equal(isTrustedMediaOrigin('https://claude.ai/'), true);
  assert.equal(isTrustedMediaOrigin('https://muse.ai/'), true);
  assert.equal(isTrustedMediaOrigin('http://chatgpt.com/'), false);
  assert.equal(isTrustedMediaOrigin('https://evil.example.com/'), false);
});
