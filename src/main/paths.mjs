import os from 'node:os';
import path from 'node:path';

export function defaultUserDataRoot({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (platform === 'win32') {
    const appData = String(env?.APPDATA || '').trim() || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'mcf-dual-browser-cockpit');
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'mcf-dual-browser-cockpit');
  }
  const xdgConfig = String(env?.XDG_CONFIG_HOME || '').trim() || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'mcf-dual-browser-cockpit');
}

export function bridgeDescriptorPath(instanceId, options = {}) {
  return path.join(defaultUserDataRoot(options), 'instances', instanceId, 'agent-bridge.json');
}

export function resolveAgentSessionToolPath({
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const configured = String(env?.MCF_AGENT_SESSION_TOOL || '').trim();
  if (configured) return configured;
  return path.join(homeDir, '.local', 'bin', 'mcf-agent-session');
}

export function resolvePythonExecutable({
  platform = process.platform,
  env = process.env,
} = {}) {
  const configured = String(env?.MCF_PYTHON_BIN || '').trim();
  if (configured) return configured;
  return platform === 'win32' ? 'python' : 'python3';
}
