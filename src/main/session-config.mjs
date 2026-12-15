import path from 'node:path';
import { mkdirSync } from 'node:fs';

export function sanitizeFileName(name) {
  return String(name || 'download').replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').slice(0, 180);
}

export function normalizeNavigation(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;

  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  }

  if (/^[\w.-]+\.[a-z]{2,}(?:[/:?#].*)?$/i.test(raw)) {
    try { return new URL(`https://${raw}`).href; } catch { return null; }
  }

  return `https://www.google.com/search?q=${encodeURIComponent(raw)}`;
}

export function isTrustedMediaOrigin(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'gemini.google.com' ||
      host.endsWith('.google.com') ||
      host === 'chatgpt.com' ||
      host.endsWith('.chatgpt.com') ||
      host.endsWith('.openai.com') ||
      host === 'claude.ai' ||
      host.endsWith('.claude.ai') ||
      host === 'muse.ai' ||
      host.endsWith('.muse.ai')
    );
  } catch {
    return false;
  }
}

export function createSessionConfigurator({ session, app, persistentBrowserSessions, emitBridgeEvent }) {
  return function configureSession(partition, { chat = false, provider = 'browser', workspace = false } = {}) {
    const existing = persistentBrowserSessions.get(partition);
    if (existing) return existing;
    const ses = session.fromPartition(partition);
    persistentBrowserSessions.set(partition, ses);

    const currentUA = ses.getUserAgent();
    if (currentUA.includes('Electron/')) {
      ses.setUserAgent(currentUA.replace(/\sElectron\/[^\s]+/g, ''));
    }

    const allowedPermissions = new Set(['media', 'audioCapture', 'clipboard-sanitized-write', 'fullscreen']);

    ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
      if (!allowedPermissions.has(permission)) return false;
      return isTrustedMediaOrigin(requestingOrigin || webContents?.getURL?.());
    });

    ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
      if (!allowedPermissions.has(permission)) {
        callback(false);
        return;
      }
      const targetUrl = details?.requestingUrl || webContents?.getURL?.();
      callback(isTrustedMediaOrigin(targetUrl));
    });

    const downloadDir = path.join(
      app.getPath('downloads'),
      workspace ? 'MCF-Workspace' : provider === 'gemini' ? 'MCF-Gemini' : provider === 'chatgpt' ? 'MCF-ChatGPT' : 'MCF-Browser',
    );
    ses.on('will-download', (_event, item) => {
      mkdirSync(downloadDir, { recursive: true });
      const filename = sanitizeFileName(item.getFilename());
      item.setSavePath(path.join(downloadDir, filename));
      emitBridgeEvent({ level: 'info', message: `Download: ${filename}` });
      item.once('done', (_e, state) => {
        emitBridgeEvent({ level: state === 'completed' ? 'ok' : 'error', message: `Download ${state}: ${filename}` });
      });
    });

    return ses;
  };
}
