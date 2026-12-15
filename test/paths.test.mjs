import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  defaultUserDataRoot,
  bridgeDescriptorPath,
  resolveAgentSessionToolPath,
  resolvePythonExecutable,
} from '../src/main/paths.mjs';

test('defaultUserDataRoot resolves platform-specific application data directories', () => {
  assert.equal(
    defaultUserDataRoot({ platform: 'linux', env: { XDG_CONFIG_HOME: '/xdg' }, homeDir: '/home/u' }),
    path.join('/xdg', 'mcf-dual-browser-cockpit'),
  );
  assert.equal(
    defaultUserDataRoot({ platform: 'linux', env: {}, homeDir: '/home/u' }),
    path.join('/home/u', '.config', 'mcf-dual-browser-cockpit'),
  );
  assert.equal(
    defaultUserDataRoot({ platform: 'darwin', env: {}, homeDir: '/Users/u' }),
    path.join('/Users/u', 'Library', 'Application Support', 'mcf-dual-browser-cockpit'),
  );
  assert.equal(
    defaultUserDataRoot({ platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, homeDir: 'C:\\Users\\u' }),
    path.join('C:\\Users\\u\\AppData\\Roaming', 'mcf-dual-browser-cockpit'),
  );
});

test('bridgeDescriptorPath targets the instance agent-bridge.json file', () => {
  assert.equal(
    bridgeDescriptorPath('notebook', { platform: 'linux', env: {}, homeDir: '/home/u' }),
    path.join('/home/u', '.config', 'mcf-dual-browser-cockpit', 'instances', 'notebook', 'agent-bridge.json'),
  );
});

test('resolveAgentSessionToolPath honors MCF_AGENT_SESSION_TOOL override', () => {
  assert.equal(
    resolveAgentSessionToolPath({ env: { MCF_AGENT_SESSION_TOOL: '/opt/bin/mcf-agent-session' }, homeDir: '/home/u' }),
    '/opt/bin/mcf-agent-session',
  );
  assert.equal(
    resolveAgentSessionToolPath({ env: {}, homeDir: '/home/u' }),
    path.join('/home/u', '.local', 'bin', 'mcf-agent-session'),
  );
});

test('resolvePythonExecutable honors MCF_PYTHON_BIN and platform defaults', () => {
  assert.equal(resolvePythonExecutable({ platform: 'linux', env: {} }), 'python3');
  assert.equal(resolvePythonExecutable({ platform: 'win32', env: {} }), 'python');
  assert.equal(resolvePythonExecutable({ platform: 'linux', env: { MCF_PYTHON_BIN: '/custom/py' } }), '/custom/py');
});
