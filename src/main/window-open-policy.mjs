// Window-open policy for pane and auxiliary windows.
//
// OAuth/connector flows (Google Drive, GitHub, ...) commonly open a popup
// with window.open('about:blank') first and only then navigate it to the
// provider authorization URL, so the opener keeps a handle for the
// postMessage/close handshake. Denying every non-http(s) URL therefore
// silently breaks those flows: the popup never exists and the connect
// dialog just closes. about:blank is allowed as a popup target; the child
// window inherits the pane session partition and stays sandboxed, and its
// own navigations/window-opens are held to this same policy.

export function isAllowedPopupUrl(url) {
  if (url === 'about:blank') return true;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

export function isAllowedNavigationUrl(url) {
  return isAllowedPopupUrl(url);
}

export function windowOpenDecision(url, partition) {
  if (!isAllowedPopupUrl(url)) {
    return { action: 'deny' };
  }
  return {
    action: 'allow',
    overrideBrowserWindowOptions: {
      width: 1080,
      height: 760,
      backgroundColor: '#0b0f14',
      autoHideMenuBar: true,
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    },
  };
}
