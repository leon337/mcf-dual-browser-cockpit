import { app, BrowserWindow, WebContentsView, ipcMain, shell, clipboard, session, screen } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LocalAgentBridge } from './bridge.mjs';
import { LedgerShadowObserver } from './message-ledger-shadow.mjs';
import { buildControlCatalog } from './control-catalog.mjs';
import { PaneAgentRuntime } from './agent-runtime.mjs';
import { agentBindingsForProfile, agentMissionIdForProfile } from './agent-identity.mjs';
import { isGenerationStopControl, isTargetGenerationActive } from './generation-control.mjs';
import { buildAgentSessionDeliveryProbe, isAgentSessionDeliveryConfirmed } from './agent-session-verification.mjs';
import { buildRestoreSafeStartupPlan } from './startup-policy.mjs';
import { instanceConfig, atomicJson } from './instance.mjs';
import { DEFAULT_CONTROL_SETTINGS, CONTROL_SETTINGS_SCHEMA, normalizeControlSettings, validateControlSettings } from './control-settings.mjs';
import { randomUUID } from 'node:crypto';
import { PaneRegistry, MAX_PANES_PER_INSTANCE, SUPPORTED_PROVIDERS, SHARED_WORKSPACE_PARTITION } from './pane-registry.mjs';
import {
  normalizeStageMode, stageSlotCapacity, chromeLayoutFor,
  STAGE_MODES, normalizeStageGridProportions, defaultStageGridProportions,
  windowMinimumSize,
} from './pane-layout.mjs';
import {
  clampZoomFactor, nextZoomFactor, zoomActionForKey, normalizePaneZoomByProfile,
} from './pane-zoom.mjs';
import { applyPaneViewBounds } from './pane-view-bounds.mjs';
import { suspensionBlockReason, planBootPanes } from './pane-suspension.mjs';
import { BATON_SCHEMA, createBatonStore, batonMatchesPane } from './baton.mjs';
import {
  MISSION_SESSIONS_SCHEMA, createMissionSessionStore, planMissionSessionOpen,
  planIdleSweep, normalizeMissionId, normalizeAgent, profileForAgent,
  parseMissionPaneLabel, normalizeThreadUrl, isReopenableThreadUrl,
} from './mission-sessions.mjs';
import { AUTH_PROBE_SCRIPT, classifyAuthSurface } from './auth-detector.mjs';
import { observeTurns, observeTurnNodes, findSendControl } from './message-dom.mjs';
import { isAllowedNavigationUrl, windowOpenDecision } from './window-open-policy.mjs';
import { normalizeProviderUrl } from './provider-url-policy.mjs';
import { resolveAgentSessionToolPath } from './paths.mjs';
import { normalizeNavigation, createSessionConfigurator } from './session-config.mjs';
import { buildComposerPresenceProbe, buildSendActionProbe } from './dom-probes/composer.mjs';
import {
  releaseClosedWindowPaneResources,
  reopenAfterWindowTeardown,
} from './window-lifecycle.mjs';

const legacyUserDataRoot = path.join(app.getPath('appData'), 'mcf-dual-browser-cockpit');
const instance = instanceConfig(process.argv, legacyUserDataRoot);
const agentBindings = agentBindingsForProfile(instance.agentProfile);
mkdirSync(instance.userData, { recursive: true, mode: 0o700 });
app.setPath('userData', instance.userData);
// Production keeps the historical shared sessionData root so persistent website
// partitions survive upgrades. Smoke/test instances may opt into a private root.
mkdirSync(instance.sessionData, { recursive: true, mode: 0o700 });
app.setPath('sessionData', instance.sessionData);
const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) app.exit(0);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');
const PRELOAD = path.join(SRC_ROOT, 'preload', 'preload.cjs');
const RENDERER = path.join(SRC_ROOT, 'renderer', 'index.html');
const execFileAsync = promisify(execFile);

// Chrome heights come from chromeLayoutFor(controlSettings.compactChrome):
// compact 36+0+28+0=64px, classic 48+36+64+28=176px.
const VIEW_GAP = 8;
const CHATGPT_URL = 'https://chatgpt.com/';
const WORKSPACE_URL = 'https://gemini.google.com/app';
const WEB_DEFAULT_URL = 'https://www.google.com/';
const paneRegistry = new PaneRegistry({ instanceId: instance.id, maxPanes: MAX_PANES_PER_INSTANCE });
const paneViews = new Map();
// Paineis preparados para envio/leitura em background (#614): id -> refs.
// Bounds reais fora da tela, sem palco/foco; restore devolve o palco.
const backgroundPreparedPanes = new Map();
// Bounds reais DENTRO da janela (fora da tela = visibility hidden por
// oclusao, provado na matriz #614 rodada 1), atras dos paineis visiveis
// (z-order baixo): pagina com viewport real sem cobrir o palco nem foco.
function backgroundPaneBounds() {
  let width = 1280; let height = 900;
  try {
    const [w, h] = mainWindow?.getContentSize?.() ?? [];
    if (Number.isFinite(w) && w > 200) width = Math.min(1280, w);
    if (Number.isFinite(h) && h > 200) height = Math.min(1200, h - 64);
  } catch {}
  return { x: 0, y: 64, width, height: Math.max(300, height) };
}

let mainWindow = null;
let windowTeardown = Promise.resolve();
let chatView = null;
let workspaceView = null;
let workspaceAuxWindow = null;
const paneAuxWindows = new Map();
const paneAuthStates = new Map();
const paneAuthTimers = new Map();
const agentSessionWindows = new Map();
const agentSessionRuntime = new Map();
// Stable persistent partitions keep browser cookies and site storage within this
// instance profile; credentials are never exported to a plaintext session vault.
const persistentBrowserSessions = new Map();
let splitRatio = 0.36;
let stageMode = '1x';
// Divider proportions per grade (persisted in runtime-state) and zoom
// factor per profileId (persisted likewise; 1 = default, not stored).
let gridProportionsByMode = defaultStageGridProportions();
let paneZoomByProfile = {};
// Frame mode actually applied to the live window; changing the
// framelessWindow setting only takes effect on the next launch.
let appliedFramelessWindow = true;
let pinnedPaneId = 'chat';
let maximizedPaneId = null;
let manualMaximizedBounds = null;
let stagePaneOrder = [];
let agentActivePaneId = null;
let controlOwner = 'agent';
let currentDisplayMode = 'cockpit';
let lastPaneLayoutDeferral = null;
let controlSettings = { ...DEFAULT_CONTROL_SETTINGS };
let bridge = null;
// Bastao visivel (#614): estado por missao, persistido em baton-state.json
// (mesmo padrao atomico de control-settings.json; sobrevive a reinicio).
let batonStore = createBatonStore();
// Sessoes paralelas por par (missao, agente) (#629): registro persistente
// em mission-sessions.json; resumedAt/lastUsedAt alimentam dwell/LRU.
let missionSessionStore = createMissionSessionStore();
const paneResumedAt = new Map();
const paneLastUsedAt = new Map();
let paneAgentRuntime = null;
let restoredRuntimeState = null;
let runtimePersistTimer = null;
const RUNTIME_STATE_VERSION = 1;
const PANE_AGENT_MISSION_ID = agentMissionIdForProfile(instance.agentProfile);

const viewState = {
  chat: { url: CHATGPT_URL, title: 'ChatGPT', loading: true, canGoBack: false, canGoForward: false },
  workspace: { url: WORKSPACE_URL, title: 'Workspace', loading: true, canGoBack: false, canGoForward: false },
};

function safeState(key, wc) {
  const history = wc.navigationHistory;
  const fallback = viewState[key] ?? { url: '', title: key, loading: false, canGoBack: false, canGoForward: false };
  const auth = paneAuthStates.get(key);
  return {
    url: wc.getURL() || fallback.url,
    title: wc.getTitle() || fallback.title,
    loading: wc.isLoading(),
    canGoBack: history.canGoBack(),
    canGoForward: history.canGoForward(),
    requiresAuth: Boolean(auth?.requiresAuth),
    authStage: auth?.stage || 'authenticated',
  };
}

function emitState(key, wc) {
  viewState[key] = safeState(key, wc);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('browser:state', { pane: key, ...viewState[key] });
  }
  bridge?.publishLiveEvent({
    type: 'PANE_STATE',
    source: 'WebContents',
    authority: 'observational',
    pane: key,
    state: { ...viewState[key] },
  });
}

function emitBridgeEvent(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('bridge:event', { timestamp: Date.now(), ...payload });
  }
}

function persistBridgeState(state) {
  const dir = app.getPath('userData');
  const output = path.join(dir, 'agent-bridge.json');
  mkdirSync(dir, { recursive: true });
  const payload = state?.enabled
    ? state
    : { enabled: false, host: '127.0.0.1', port: null, token: null };
  atomicJson(output, {
    ...payload,
    instanceId: instance.id,
    agentProfile: instance.agentProfile,
    pid: process.pid,
    version: app.getVersion(),
  });
}


function runtimeStateFile() {
  return path.join(app.getPath('userData'), 'runtime-state.json');
}

function normalizeRestoredUrl(value, fallback, provider = 'web') {
  return normalizeProviderUrl(value, provider, fallback);
}

function loadRuntimeState() {
  try {
    const file = runtimeStateFile();
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.version !== RUNTIME_STATE_VERSION) return null;
    return parsed;
  } catch (error) {
    console.error('Falha ao carregar runtime-state:', error.message);
    return null;
  }
}

function restoredWindowBounds() {
  const raw = restoredRuntimeState?.window?.bounds;
  if (!raw || ![raw.x, raw.y, raw.width, raw.height].every(Number.isFinite)) return null;
  const requested = {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width: Math.max(900, Math.round(raw.width)),
    height: Math.max(620, Math.round(raw.height)),
  };
  try {
    const area = screen.getDisplayMatching(requested).workArea;
    const width = Math.min(requested.width, area.width);
    const height = Math.min(requested.height, area.height);
    const x = Math.min(Math.max(requested.x, area.x), area.x + area.width - width);
    const y = Math.min(Math.max(requested.y, area.y), area.y + area.height - height);
    return { x, y, width, height };
  } catch {
    return requested;
  }
}

function snapshotRuntimeState() {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const panes = paneRegistry.list().map((pane) => {
    const wc = getPane(pane.id);
    const fallback = restoredRuntimeState?.panes?.find(item => item.id === pane.id);
    return {
      id: pane.id,
      provider: pane.provider,
      profileId: pane.profileId,
      label: pane.label,
      missionId: pane.missionId ?? null,
      agent: pane.agent ?? null,
      suspended: pane.suspended === true,
      url: normalizeRestoredUrl(
        wc?.getURL?.() || (pane.suspended ? pane.initialUrl : fallback?.url || pane.initialUrl),
        paneDefaultUrl(pane.provider), pane.provider),
    };
  });
  const chatUrl = panes.find(pane => pane.id === 'chat')?.url || CHATGPT_URL;
  const workspaceUrl = panes.find(pane => pane.id === 'workspace')?.url || WORKSPACE_URL;
  return {
    version: RUNTIME_STATE_VERSION,
    chat: { url: chatUrl },
    workspace: { url: workspaceUrl },
    panes,
    splitRatio,
    stageMode,
    gridProportions: gridProportionsByMode,
    paneZoomByProfile,
    pinnedPaneId,
    stagePaneOrder: [...stagePaneOrder],
    window: {
      bounds: mainWindow.getNormalBounds(),
      maximized: mainWindow.isMaximized(),
    },
    savedAt: new Date().toISOString(),
  };
}

function persistRuntimeState() {
  const state = snapshotRuntimeState();
  if (!state) return null;
  syncMissionSessionsFromPanes();
  const file = runtimeStateFile();
  atomicJson(file, state);
  restoredRuntimeState = state;
  return state;
}

function scheduleRuntimeStatePersist(delay = 250) {
  if (runtimePersistTimer) clearTimeout(runtimePersistTimer);
  runtimePersistTimer = setTimeout(() => {
    runtimePersistTimer = null;
    try { persistRuntimeState(); } catch (error) {
      emitBridgeEvent({ level: 'error', message: 'Falha ao persistir sessão: ' + error.message });
    }
  }, delay);
}

const configureSession = createSessionConfigurator({
  session,
  app,
  persistentBrowserSessions,
  emitBridgeEvent,
});

async function inspectPaneAuth(paneId) {
  const id = paneRegistry.resolveId(paneId) || paneId;
  const wc = getPane(id);
  if (!wc || wc.isDestroyed()) {
    return {
      requiresAuth: false,
      stage: 'unavailable',
      providerHint: null,
      url: null,
      title: '',
      loginOptions: [],
      accounts: [],
      hasPasswordField: false,
      hasEmailOrUsernameField: false,
      hasCaptchaOr2FA: false,
      popupTarget: null,
      checkedAt: new Date().toISOString(),
    };
  }

  let mainProbe = { url: wc.getURL(), title: wc.getTitle() };
  try {
    const probed = await wc.executeJavaScript(AUTH_PROBE_SCRIPT, true);
    if (probed && typeof probed === 'object') mainProbe = probed;
  } catch {}

  const popups = [];
  const auxSet = paneAuxWindows.get(id);
  if (auxSet) {
    for (const win of auxSet) {
      if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) continue;
      let popupProbe = { url: win.webContents.getURL(), title: win.webContents.getTitle() };
      try {
        const probed = await win.webContents.executeJavaScript(AUTH_PROBE_SCRIPT, true);
        if (probed && typeof probed === 'object') popupProbe = probed;
      } catch {}
      popups.push(popupProbe);
    }
  }

  return classifyAuthSurface({ ...mainProbe, popups });
}

async function refreshPaneAuthState(key) {
  const wc = getPane(key);
  if (!wc || wc.isDestroyed()) return null;
  const previous = paneAuthStates.get(key);
  const next = await inspectPaneAuth(key);
  paneAuthStates.set(key, next);
  emitState(key, wc);

  const becameAuthRequired = next.requiresAuth && (!previous?.requiresAuth || previous?.stage !== next.stage);
  const becameAuthenticated = Boolean(previous?.requiresAuth) && !next.requiresAuth;
  if (becameAuthenticated) {
    bridge?.publishLiveEvent({
      type: 'AUTH_RESOLVED',
      source: 'AuthDetector',
      authority: 'observational',
      pane: key,
      auth: next,
    });
    emitBridgeEvent({
      level: 'ok',
      message: `${key}: sessão autenticada confirmada`,
    });
  }
  if (becameAuthRequired) {
    bridge?.publishLiveEvent({
      type: 'AUTH_REQUIRED',
      source: 'AuthDetector',
      authority: 'observational',
      pane: key,
      auth: next,
    });
    emitBridgeEvent({
      level: 'warn',
      message: `${key}: tela de login detectada (${next.stage})`,
    });
  }
  return next;
}

function schedulePaneAuthCheck(key, delay = 350) {
  const existing = paneAuthTimers.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    paneAuthTimers.delete(key);
    refreshPaneAuthState(key).catch(() => {});
  }, delay);
  paneAuthTimers.set(key, timer);
}

// Applies the shared window-open/navigation policy to a webContents and,
// recursively, to every auxiliary window it spawns (OAuth popups often
// open about:blank first and navigate afterwards; see
// window-open-policy.mjs). onChildWindow, when given, observes each
// created child window.
function applyWindowOpenPolicy(wc, partition, onChildWindow = null) {
  wc.setWindowOpenHandler(({ url }) => {
    const decision = windowOpenDecision(url, partition);
    if (decision.action === 'deny') {
      emitBridgeEvent({ level: 'info', message: 'Protocolo externo bloqueado.' });
    }
    return decision;
  });
  wc.on('will-navigate', (event, url) => {
    if (!isAllowedNavigationUrl(url)) {
      event.preventDefault();
      emitBridgeEvent({ level: 'info', message: 'Protocolo externo bloqueado.' });
    }
  });
  wc.on('did-create-window', (childWindow) => {
    applyWindowOpenPolicy(childWindow.webContents, partition, onChildWindow);
    if (typeof childWindow.show === 'function') childWindow.show();
    if (typeof childWindow.focus === 'function') childWindow.focus();
    if (onChildWindow) onChildWindow(childWindow);
  });
}

function secureWebContents(key, view, partition) {
  const wc = view.webContents;
  wc.setAudioMuted(false);

  // Cockpit shortcuts from inside a pane: Ctrl+K opens the command palette,
  // Ctrl+1..9 switches agent. Plain digits stay with the page/composer.
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return;
    // Ctrl+Plus / Ctrl+Minus / Ctrl+0: zoom of the focused pane, persisted
    // per profile. Intercepted so the page never zooms on its own.
    const zoomAction = zoomActionForKey(input.key);
    if (zoomAction) {
      event.preventDefault();
      applyPaneZoom(key, zoomAction);
      return;
    }
    const keyName = String(input.key || '').toLowerCase();
    const shortcut = keyName === 'k'
      ? 'palette'
      : (/^[1-9]$/.test(keyName) ? `pane-${keyName}` : null);
    if (!shortcut) return;
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('browser:state', { pane: 'shortcut', shortcut });
    }
  });

  applyWindowOpenPolicy(wc, partition, (childWindow) => {
    let auxSet = paneAuxWindows.get(key);
    if (!auxSet) {
      auxSet = new Set();
      paneAuxWindows.set(key, auxSet);
    }
    auxSet.add(childWindow);
    childWindow.webContents.setAudioMuted(false);

    if (key === 'workspace') {
      workspaceAuxWindow = childWindow;
      emitBridgeEvent({
        level: 'info',
        message: 'Workspace auxiliar detectado: ' + (childWindow.webContents.getTitle() || 'janela web'),
      });
    }

    childWindow.webContents.on('did-finish-load', () => schedulePaneAuthCheck(key, 250));
    childWindow.webContents.on('did-navigate', () => schedulePaneAuthCheck(key, 250));
    childWindow.webContents.on('page-title-updated', () => {
      if (key === 'workspace') {
        emitBridgeEvent({
          level: 'info',
          message: 'Workspace auxiliar: ' + (childWindow.webContents.getTitle() || 'janela web'),
        });
      }
      schedulePaneAuthCheck(key, 300);
    });
    childWindow.on('closed', () => {
      auxSet.delete(childWindow);
      if (auxSet.size === 0) paneAuxWindows.delete(key);
      if (key === 'workspace' && workspaceAuxWindow === childWindow) {
        workspaceAuxWindow = null;
        emitBridgeEvent({ level: 'info', message: 'Workspace auxiliar fechado.' });
      }
      schedulePaneAuthCheck(key, 350);
    });
    schedulePaneAuthCheck(key, 350);
  });

  const eventUrl = () => {
    try {
      const parsed = new URL(wc.getURL());
      if (!['http:', 'https:'].includes(parsed.protocol)) return null;
      parsed.search = '';
      parsed.hash = '';
      return parsed.href;
    } catch {
      return null;
    }
  };
  const publishNavigationEvent = (type, extra = {}) => bridge?.publishLiveEvent({
    type,
    source: 'WebContents',
    authority: 'observational',
    pane: key,
    url: eventUrl(),
    title: typeof wc.getTitle === 'function' ? wc.getTitle() : null,
    loading: typeof wc.isLoading === 'function' ? wc.isLoading() : false,
    ...extra,
  });

  for (const eventName of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page']) {
    wc.on(eventName, (_event, navigationUrl, navigationArg) => {
      emitState(key, wc);
      const typeByEvent = {
        'did-start-loading': 'NAVIGATION_STARTED',
        'did-stop-loading': 'NAVIGATION_FINISHED',
        'did-navigate': 'NAVIGATED',
        'did-navigate-in-page': 'IN_PAGE_NAVIGATION',
      };
      publishNavigationEvent(typeByEvent[eventName], {
        navigationUrl: typeof navigationUrl === 'string' ? (() => {
          try { const u = new URL(navigationUrl); u.search = ''; u.hash = ''; return ['http:', 'https:'].includes(u.protocol) ? u.href : null; } catch { return null; }
        })() : eventUrl(),
        isInPlace: eventName === 'did-navigate-in-page',
        isMainFrame: eventName === 'did-navigate-in-page' ? Boolean(navigationArg) : true,
      });
      if (eventName !== 'did-start-loading') {
        scheduleRuntimeStatePersist();
        schedulePaneAuthCheck(key, 350);
      }
    });
  }
  wc.on('did-finish-load', () => {
    schedulePaneAuthCheck(key, 350);
  });
  wc.on('page-title-updated', (_event, title) => {
    emitState(key, wc);
    publishNavigationEvent('PAGE_TITLE_UPDATED', { title: String(title || wc.getTitle() || '').slice(0, 300) });
    // SPA login flows often finish without a navigation event; a title
    // change is a cheap signal to re-check auth so a stale login alert
    // does not linger on an already authenticated pane.
    schedulePaneAuthCheck(key, 350);
  });
  wc.on('render-process-gone', (_event, details) => {
    publishNavigationEvent('RENDERER_CRASHED', { reason: String(details?.reason || 'unknown').slice(0, 100), exitCode: Number.isFinite(details?.exitCode) ? details.exitCode : null });
    emitBridgeEvent({ level: 'error', message: `${key}: renderer encerrado (${details.reason}).` });
  });
  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (errorCode !== -3) publishNavigationEvent('NAVIGATION_FAILED', {
      errorCode: Number.isFinite(errorCode) ? errorCode : null,
      error: String(errorDescription || '').slice(0, 240),
      failedUrl: (() => { try { const u = new URL(validatedURL); u.search = ''; u.hash = ''; return ['http:', 'https:'].includes(u.protocol) ? u.href : null; } catch { return null; } })(),
      isMainFrame: Boolean(isMainFrame),
    });
    if (!isMainFrame || errorCode === -3) return;
    emitBridgeEvent({ level: 'error', message: `${key}: falha de carregamento (${errorCode}).` });
  });
}


function agentSessionToolPath() {
  return resolveAgentSessionToolPath({ env: process.env, homeDir: app.getPath('home') });
}

async function runAgentSessionTool(args) {
  const tool = agentSessionToolPath();
  if (!existsSync(tool)) throw new Error('mcf_agent_session_tool_missing');
  const { stdout } = await execFileAsync(tool, args, {
    timeout: 15000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env },
  });
  const output = String(stdout || '').trim();
  if (!output) throw new Error('mcf_agent_session_empty_response');
  try {
    return JSON.parse(output);
  } catch {
    throw new Error('mcf_agent_session_invalid_json');
  }
}


function paneAgentStateFile() {
  return path.join(app.getPath('userData'), 'agent-identities.json');
}

function loadPaneAgentState() {
  try {
    const file = paneAgentStateFile();
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    emitBridgeEvent({ level: 'error', message: 'Agent Identity: estado inválido — ' + error.message });
    return null;
  }
}

function savePaneAgentState(state) {
  atomicJson(paneAgentStateFile(), state);
}

function projectRootForPane(pane) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) return CHATGPT_URL;
  try {
    const current = new URL(wc.getURL());
    if (current.hostname === 'chatgpt.com') {
      const match = current.pathname.match(/^\/g\/([^/]+)/);
      if (match) return current.origin + '/g/' + match[1];
    }
  } catch {}
  return CHATGPT_URL;
}

async function freshAgentConversation(pane) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) throw new Error('pane_unavailable');
  const target = projectRootForPane(pane);
  if (wc.getURL() !== target) await wc.loadURL(target);
  const ready = await waitForChatComposer(wc, 30000);
  if (!ready) throw new Error('chat_composer_not_found');
  return { ok: true, url: wc.getURL() };
}

async function reconcileFreshAgentConversation(pane) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) {
    return { ok: false, fresh: false, composerAvailable: false, error: 'pane_unavailable' };
  }

  const currentUrl = wc.getURL();
  const target = projectRootForPane(pane);
  if (currentUrl !== target) {
    return {
      ok: false,
      fresh: false,
      composerAvailable: false,
      error: 'fresh_conversation_navigation_unconfirmed',
      url: currentUrl,
      target,
    };
  }

  const ready = await waitForChatComposer(wc, 3000);
  return {
    ok: Boolean(ready),
    fresh: Boolean(ready),
    composerAvailable: Boolean(ready),
    error: ready ? null : 'fresh_conversation_composer_unconfirmed',
    url: wc.getURL(),
    target,
  };
}

async function inspectIdentityBootstrap(
  pane,
  {
    agentId = null,
    sessionId = null,
    contractDigest = null,
    marker = null,
    userMessageId = null,
    expectedConversationUrl = null,
    expectedProjectRoot = null,
  } = {},
) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) {
    return { ok: false, verified: false, error: 'pane_unavailable' };
  }
  if (!agentId || !sessionId || !contractDigest || !marker) {
    return { ok: false, verified: false, error: 'identity_bootstrap_probe_invalid' };
  }

  const script = [
    '(() => {',
    'const agentId=' + JSON.stringify(agentId) + ';',
    'const sessionId=' + JSON.stringify(sessionId) + ';',
    'const contractDigest=' + JSON.stringify(contractDigest) + ';',
    'const marker=' + JSON.stringify(marker) + ';',
    'const expectedUserMessageId=' + JSON.stringify(userMessageId) + ';',
    'const expectedConversationUrl=' + JSON.stringify(expectedConversationUrl) + ';',
    'const expectedProjectRoot=' + JSON.stringify(expectedProjectRoot) + ';',
    'const observeTurnNodes=' + observeTurnNodes.toString() + ';',
    'const observeTurns=' + observeTurns.toString() + ';',
    'const messages=observeTurns(document);',
    'const users=messages.filter(n=>n.role==="user");',
    'const textOf=n=>String(n?.text||"");',
    'const header="[MCF PANE AGENT IDENTITY]";',
    'const agentNeedle="agent_id: "+agentId;',
    'const sessionNeedle="session_id: "+sessionId;',
    'const digestNeedle="contract_sha256: "+contractDigest;',
    'const identityAttempts=users.filter(n=>{const t=textOf(n);return t.includes(header)&&t.includes(agentNeedle);});',
    'const matches=identityAttempts.filter(n=>{const t=textOf(n);return t.includes(sessionNeedle)&&t.includes(digestNeedle);});',
    'let user=null;',
    'if(expectedUserMessageId){user=matches.find(n=>n.messageId===expectedUserMessageId)||null;}',
    'else if(matches.length===1){user=matches[0];}',
    'const userAnchorFound=Boolean(user);',
    'const conflictingAttempt=identityAttempts.some(n=>n!==user);',
    'const userIndex=user?messages.indexOf(user):-1;',
    'let nextUserIndex=messages.length;',
    'if(userIndex>=0){for(let i=userIndex+1;i<messages.length;i+=1){if(messages[i].role==="user"){nextUserIndex=i;break;}}}',
    'const assistants=userIndex>=0?messages.slice(userIndex+1,nextUserIndex).filter(n=>n.role==="assistant"):[];',
    'const markerNode=assistants.find(n=>textOf(n).includes(marker))||null;',
    'const markerObserved=Boolean(markerNode);',
    'const url=location.href;',
    'const conversationUrlOk=!expectedConversationUrl||url===expectedConversationUrl;',
    'const projectRootOk=!expectedProjectRoot||url===expectedProjectRoot||url.startsWith((expectedProjectRoot.endsWith("/")?expectedProjectRoot.slice(0,-1):expectedProjectRoot)+"/");',
    'const verified=userAnchorFound&&markerObserved&&!conflictingAttempt&&conversationUrlOk&&projectRootOk;',
    'return {',
    'ok:true,verified,userAnchorFound,markerObserved,conflictingAttempt,',
    'matchingUserCount:matches.length,identityAttemptCount:identityAttempts.length,',
    'conversationUrlOk,projectRootOk,',
    'userMessageId:user?.messageId||null,',
    'assistantMessageId:markerNode?.messageId||null,',
    'url,',
    'error:verified?null:conflictingAttempt?"identity_bootstrap_conflicting_attempt":!userAnchorFound?"identity_bootstrap_user_anchor_not_found":!markerObserved?"identity_bootstrap_marker_not_linked":!conversationUrlOk?"identity_bootstrap_conversation_mismatch":"identity_bootstrap_project_mismatch"',
    '};',
    '})()',
  ].join('\n');

  return wc.executeJavaScript(script, true).catch(error => ({
    ok: false,
    verified: false,
    error: 'identity_bootstrap_probe_failed',
    detail: error?.message ?? String(error),
  }));
}

async function waitForConversationUrl(pane, timeoutMs = 15000) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) return null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = wc.getURL();
    try {
      const parsed = new URL(current);
      if (parsed.hostname === 'chatgpt.com' && /\/c\/[^/]+/.test(parsed.pathname)) return current;
    } catch {}
    await sleep(250);
  }
  return wc.getURL();
}

async function waitForAssistantMarker(pane, marker, timeoutMs = 60000) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (wc.isDestroyed()) return false;
    const found = await wc.executeJavaScript(
      '(() => { const observeTurnNodes=' + observeTurnNodes.toString() + ';'
      + ' const observeTurns=' + observeTurns.toString() + ';'
      + ' return observeTurns(document).some(turn => turn.role === "assistant"'
      + ' && String(turn.text || "").includes(' + JSON.stringify(marker) + ')); })()',
      true,
    ).catch(() => false);
    if (found) return true;
    await sleep(500);
  }
  return false;
}

async function waitForAssistantStart(
  pane,
  {
    marker = null,
    userMessageId = null,
    baselineAssistantMessageId = null,
  } = {},
  timeoutMs = 60000,
) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) {
    return { ok: false, accepted: false, error: 'pane_unavailable' };
  }

  const deadline = Date.now() + timeoutMs;
  let positiveActivityObserved = false;
  let lastActivityAt = null;

  while (Date.now() < deadline) {
    if (wc.isDestroyed()) {
      return { ok: false, accepted: false, error: 'pane_destroyed' };
    }

    const snapshot = await wc.executeJavaScript(
      `(() => {
        const marker = ${JSON.stringify(marker)};
        const userMessageId = ${JSON.stringify(userMessageId)};
        const baselineAssistantMessageId = ${JSON.stringify(baselineAssistantMessageId)};
        const isStopControl = ${isGenerationStopControl.toString()};
        const visible = (el) => {
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return rect.width > 0 && rect.height > 0
            && style.display !== 'none'
            && style.visibility !== 'hidden';
        };
        const stopControl = [...document.querySelectorAll('button')].find(button =>
          visible(button) && isStopControl({
            ariaLabel: button.getAttribute('aria-label'),
            testId: button.getAttribute('data-testid'),
            title: button.title,
            text: button.innerText,
          })
        );
        const busyObserved = [...document.querySelectorAll('[aria-busy="true"]')].some(visible);
        const statusText = [...document.querySelectorAll('[role="status"],[aria-live],[data-state="running"]')]
          .filter(visible)
          .map(node => String(node.innerText || node.textContent || ''))
          .join(' ');
        const activityTextObserved = /pensando|thinking|ferramenta chamada|tool called|tool use|analisando|working|processing|searching|pesquisando/i.test(statusText);
        const activityObserved = Boolean(stopControl || busyObserved || activityTextObserved);

        const observeTurnNodes = ${observeTurnNodes.toString()};
        const allMessages = observeTurnNodes(document);
        const assistants = allMessages.filter(turn => turn.role === 'assistant');
        if (!assistants.length) {
          return {
            found:false,
            generationActive:Boolean(stopControl),
            activityObserved,
            busyObserved,
            activityTextObserved,
            url:location.href,
          };
        }

        let candidate = null;
        let linkedUserMessageId = null;

        if (userMessageId) {
          const userIndex = allMessages.findIndex(turn =>
            turn.role === 'user' && turn.messageId === userMessageId
          );
          if (userIndex < 0) {
            return {
              found:false,
              error:'delivered_user_message_not_found',
              generationActive:Boolean(stopControl),
              activityObserved,
              busyObserved,
              activityTextObserved,
              url:location.href,
            };
          }
          linkedUserMessageId = userMessageId;
          const userTurnObj = allMessages[userIndex];
          const turns = [...document.querySelectorAll('section[data-testid^="conversation-turn-"], [data-turn-key]')];
          const userTurn = userTurnObj.turnNode;
          const userTurnIndex = turns.indexOf(userTurn);
          const nextTurn = userTurnIndex >= 0 ? turns[userTurnIndex + 1] : null;
          const nextTurnText = String(nextTurn?.innerText || nextTurn?.textContent || '').trim();
          const nextTurnHasUser = Boolean(nextTurn?.querySelector('[data-message-author-role="user"], [data-content-search-unit-key$=":user"]'));
          const nextTurnHasAssistant = Boolean(nextTurn?.querySelector('[data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"]'));
          const interruptionButton = nextTurn
            ? [...nextTurn.querySelectorAll('button')].find(button => {
                const text = String(button.innerText || button.textContent || '').trim();
                return /^(racioc[ií]nio interrompido|reasoning interrupted|generation interrupted|response interrupted)$/i.test(text);
              })
            : null;
          if (nextTurn && !nextTurnHasUser && !nextTurnHasAssistant && interruptionButton) {
            return {
              found:false,
              interrupted:true,
              linkedUserMessageId,
              interruptionText:nextTurnText.slice(0, 500),
              generationActive:Boolean(stopControl),
              activityObserved,
              url:location.href,
            };
          }
          for (let i = userIndex + 1; i < allMessages.length; i += 1) {
            const role = allMessages[i].role;
            if (role === 'user') break;
            if (role === 'assistant') {
              candidate = allMessages[i];
              break;
            }
          }
        } else if (baselineAssistantMessageId) {
          const baselineIndex = assistants.findIndex(turn =>
            turn.messageId === baselineAssistantMessageId
          );
          if (baselineIndex >= 0 && baselineIndex < assistants.length - 1) {
            candidate = assistants[assistants.length - 1];
          } else if (baselineIndex < 0) {
            const last = assistants[assistants.length - 1];
            const lastId = last?.messageId || null;
            if (lastId && lastId !== baselineAssistantMessageId) candidate = last;
          }
        } else {
          candidate = assistants[assistants.length - 1];
        }

        if (!candidate) {
          return {
            found:false,
            generationActive:Boolean(stopControl),
            activityObserved,
            busyObserved,
            activityTextObserved,
            url:location.href,
          };
        }
        const assistantMessageId = candidate.messageId || null;
        if (!assistantMessageId) {
          return {
            found:false,
            generationActive:Boolean(stopControl),
            activityObserved,
            url:location.href,
          };
        }

        const text = String(candidate.text || '');
        return {
          found:true,
          assistantMessageId,
          linkedUserMessageId,
          markerObserved:Boolean(marker && text.includes(marker)),
          generationActive:Boolean(stopControl),
          activityObserved:Boolean(activityObserved || text.trim()),
          textLength:text.length,
          url:location.href,
        };
      })()`,
      true,
    ).catch(() => null);

    if (snapshot?.generationActive || snapshot?.activityObserved) {
      positiveActivityObserved = true;
      lastActivityAt = Date.now();
    }

    if (snapshot?.interrupted) {
      return {
        ok: false,
        accepted: false,
        interrupted: true,
        error: 'assistant_interrupted',
        terminalSignal: 'assistant_interrupted',
        linkedUserMessageId: snapshot.linkedUserMessageId ?? userMessageId ?? null,
        interruptionText: snapshot.interruptionText ?? null,
        generationActive: Boolean(snapshot.generationActive),
        activityObserved: Boolean(snapshot.activityObserved),
        positiveActivityObserved,
        lastActivityAt,
        url: snapshot.url ?? wc.getURL(),
      };
    }

    if (snapshot?.found && snapshot?.assistantMessageId) {
      return {
        ok: true,
        accepted: true,
        assistantMessageId: snapshot.assistantMessageId,
        linkedUserMessageId: snapshot.linkedUserMessageId ?? userMessageId ?? null,
        baselineAssistantMessageId,
        markerObserved: Boolean(snapshot.markerObserved),
        generationActive: Boolean(snapshot.generationActive),
        activityObserved: Boolean(snapshot.activityObserved),
        positiveActivityObserved,
        lastActivityAt,
        url: snapshot.url ?? wc.getURL(),
      };
    }

    await sleep(250);
  }

  return {
    ok: false,
    accepted: false,
    error: 'assistant_start_timeout',
    generationActive: false,
    activityObserved: positiveActivityObserved,
    positiveActivityObserved,
    lastActivityAt,
    linkedUserMessageId: userMessageId ?? null,
    baselineAssistantMessageId,
    url: wc.getURL(),
  };
}

async function waitForAssistantResult(
  pane,
  {
    marker = null,
    assistantMessageId = null,
    userMessageId = null,
    expectedConversationUrl = null,
  },
  timeoutMs = 120000,
) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) {
    return { ok: false, generationFinished: false, terminalSignal: 'pane_unavailable' };
  }

  let expectedConversationId = null;
  try {
    const parsedExpected = new URL(expectedConversationUrl);
    expectedConversationId = parsedExpected.pathname.match(/\/c\/([^/]+)/)?.[1] ?? null;
  } catch {}

  const deadline = Date.now() + timeoutMs;
  let lastMessageId = null;
  let lastText = '';
  let stableSince = 0;
  let anchorMissingSince = 0;

  while (Date.now() < deadline) {
    if (wc.isDestroyed()) {
      return { ok: false, generationFinished: false, terminalSignal: 'pane_destroyed' };
    }

    if (expectedConversationId && !wc.isLoading()) {
      const currentUrl = wc.getURL();
      let currentConversationId = null;
      try {
        currentConversationId = new URL(currentUrl).pathname.match(/\/c\/([^/]+)/)?.[1] ?? null;
      } catch {}
      if (currentConversationId !== expectedConversationId) {
        return {
          ok: false,
          generationFinished: false,
          generationActive: null,
          terminalSignal: 'conversation_changed',
          expectedConversationId,
          currentConversationId,
          assistantMessageId: lastMessageId ?? assistantMessageId ?? null,
          linkedUserMessageId: userMessageId ?? null,
          url: currentUrl,
          stableForMs: 0,
          finalActionsObserved: false,
        };
      }
    }

    const snapshot = await wc.executeJavaScript(
      `(() => {
        const marker = ${JSON.stringify(marker)};
        const acceptedAssistantMessageId = ${JSON.stringify(assistantMessageId)};
        const userMessageId = ${JSON.stringify(userMessageId)};
        const isStopControl = ${isGenerationStopControl.toString()};
        const targetGenerationActive = ${isTargetGenerationActive.toString()};
        const visible = (el) => {
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return rect.width > 0 && rect.height > 0
            && style.display !== 'none'
            && style.visibility !== 'hidden';
        };
        const observeTurnNodes = ${observeTurnNodes.toString()};
        const allMessages = observeTurnNodes(document);
        const assistants = allMessages.filter(turn => turn.role === 'assistant');

        let message = null;
        let linkedUserMessageId = null;

        if (userMessageId) {
          const userIndex = allMessages.findIndex(turn =>
            turn.role === 'user' && turn.messageId === userMessageId
          );
          if (userIndex < 0) {
            return {
              found: false,
              anchorMissing: true,
              generationActive: null,
              finalActionsObserved: false,
              linkedUserMessageId: userMessageId,
              url: location.href,
            };
          }
          if (userIndex >= 0) {
            linkedUserMessageId = userMessageId;
            const userTurnObj = allMessages[userIndex];
            const turns = [...document.querySelectorAll('section[data-testid^="conversation-turn-"], [data-turn-key]')];
            const userTurn = userTurnObj.turnNode;
            const userTurnIndex = turns.indexOf(userTurn);
            const nextTurn = userTurnIndex >= 0 ? turns[userTurnIndex + 1] : null;
            const nextTurnText = String(nextTurn?.innerText || nextTurn?.textContent || '').trim();
            const nextTurnHasUser = Boolean(nextTurn?.querySelector('[data-message-author-role="user"], [data-content-search-unit-key$=":user"]'));
            const nextTurnHasAssistant = Boolean(nextTurn?.querySelector('[data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"]'));
            const interruptionButton = nextTurn
              ? [...nextTurn.querySelectorAll('button')].find(button => {
                  const text = String(button.innerText || button.textContent || '').trim();
                  return /^(racioc[ií]nio interrompido|reasoning interrupted|generation interrupted|response interrupted)$/i.test(text);
                })
              : null;
            if (nextTurn && !nextTurnHasUser && !nextTurnHasAssistant && interruptionButton) {
              return {
                found: false,
                interrupted: true,
                generationActive: false,
                finalActionsObserved: false,
                linkedUserMessageId,
                interruptionText: nextTurnText.slice(0, 500),
                url: location.href,
              };
            }
            for (let i = userIndex + 1; i < allMessages.length; i += 1) {
              const role = allMessages[i].role;
              if (role === 'user') break;
              if (role === 'assistant') {
                message = allMessages[i];
                break;
              }
            }
          }
        }

        if (!message && acceptedAssistantMessageId) {
          message = assistants.find(turn =>
            turn.messageId === acceptedAssistantMessageId
          ) || null;
        }

        if (!message && !acceptedAssistantMessageId) {
          message = [...assistants].reverse().find(turn =>
            marker && String(turn.text || '').includes(marker)
          ) || null;
        }

        if (!message) {
          return {
            found: false,
            generationActive: true,
            finalActionsObserved: false,
            linkedUserMessageId,
          };
        }

        const text = String(message.text || '');
        const currentAssistantMessageId = message.messageId || null;
        const assistantIdMigratedFrom = acceptedAssistantMessageId
          && currentAssistantMessageId
          && currentAssistantMessageId !== acceptedAssistantMessageId
          && String(acceptedAssistantMessageId).startsWith('request-placeholder-')
          ? acceptedAssistantMessageId
          : null;
        const messageIndex = allMessages.indexOf(message);
        const laterUserMessageObserved = messageIndex >= 0
          && allMessages.slice(messageIndex + 1).some(turn => turn.role === 'user');
        const stopControl = [...document.querySelectorAll('button')].find(button => {
          if (!visible(button)) return false;
          return isStopControl({
            ariaLabel: button.getAttribute('aria-label'),
            testId: button.getAttribute('data-testid'),
            title: button.title,
            text: button.innerText,
          });
        });

        const turn = message.turnNode;
        const turnText = String(turn?.innerText || turn?.textContent || '').trim();
        const turnInterruptionButton = turn
          ? [...turn.querySelectorAll('button')].find(button => {
              const text = String(button.innerText || button.textContent || '').trim();
              return /^(racioc[ií]nio interrompido|reasoning interrupted|generation interrupted|response interrupted)$/i.test(text);
            })
          : null;
        const interrupted = Boolean(
          turnInterruptionButton
          && !turn?.querySelector('[data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"]')
          && !turn?.querySelector('[data-message-author-role="user"], [data-content-search-unit-key$=":user"]')
        );
        const finalActionButtons = turn
          ? [...turn.querySelectorAll('button')].filter(visible)
          : [];
        const finalActionsObserved = finalActionButtons.some(button => {
          const label = String(
            button.getAttribute('aria-label')
            || button.getAttribute('data-testid')
            || button.title
            || button.innerText
            || ''
          ).toLowerCase();
          return label.includes('copy')
            || label.includes('copiar')
            || label.includes('copy-turn-action-button')
            || label.includes('add to library')
            || label.includes('adicionar à biblioteca')
            || label.includes('open editor')
            || label.includes('abrir editor');
        });

        return {
          found: true,
          text,
          assistantMessageId: currentAssistantMessageId,
          linkedUserMessageId,
          assistantIdMigratedFrom,
          interrupted,
          interruptionText: interrupted ? turnText.slice(0, 500) : null,
          generationActive: targetGenerationActive({
            stopControlPresent: Boolean(stopControl),
            laterUserMessageObserved,
          }),
          laterUserMessageObserved,
          finalActionsObserved,
          url: location.href,
        };
      })()`,
      true,
    ).catch(() => null);

    if (snapshot?.interrupted) {
      return {
        ok: false,
        interrupted: true,
        generationFinished: false,
        generationActive: false,
        terminalSignal: 'assistant_interrupted',
        assistantMessageId: snapshot.assistantMessageId ?? assistantMessageId ?? null,
        linkedUserMessageId: snapshot.linkedUserMessageId ?? userMessageId ?? null,
        interruptionText: snapshot.interruptionText ?? null,
        url: snapshot.url ?? wc.getURL(),
      };
    }

    if (!snapshot?.found) {
      if (snapshot?.anchorMissing) {
        if (!anchorMissingSince) anchorMissingSince = Date.now();
        if (Date.now() - anchorMissingSince >= 5000) {
          return {
            ok: false,
            generationFinished: false,
            generationActive: snapshot?.generationActive ?? null,
            terminalSignal: 'conversation_anchor_lost',
            assistantMessageId: lastMessageId ?? assistantMessageId ?? null,
            linkedUserMessageId: userMessageId ?? null,
            url: snapshot?.url ?? wc.getURL(),
            stableForMs: 0,
            finalActionsObserved: false,
          };
        }
      } else {
        anchorMissingSince = 0;
      }
      lastMessageId = null;
      lastText = '';
      stableSince = 0;
      await sleep(400);
      continue;
    }
    anchorMissingSince = 0;

    const now = Date.now();
    if (snapshot.assistantMessageId === lastMessageId && snapshot.text === lastText) {
      if (!stableSince) stableSince = now;
    } else {
      lastMessageId = snapshot.assistantMessageId;
      lastText = snapshot.text;
      stableSince = now;
    }

    const stableForMs = Math.max(0, now - stableSince);
    const normalizedText = String(snapshot.text || '').trim();
    const definitiveAssistantId = Boolean(snapshot.assistantMessageId)
      && !String(snapshot.assistantMessageId).startsWith('request-placeholder-');
    const transientText = /^(pensando|thinking)(?:\.{0,3})?$/i.test(normalizedText)
      || /^(racioc[ií]nio interrompido|reasoning interrupted|generation interrupted|response interrupted)$/i.test(normalizedText);
    const terminal = !snapshot.generationActive
      && !snapshot.interrupted
      && snapshot.finalActionsObserved
      && definitiveAssistantId
      && !transientText
      && stableForMs >= 1200;

    if (terminal) {
      let conversationId = null;
      try {
        const parsed = new URL(snapshot.url);
        const match = parsed.pathname.match(/\/c\/([^/]+)/);
        conversationId = match?.[1] ?? null;
      } catch {}

      if (!conversationId) {
        return {
          ok: false,
          generationFinished: false,
          generationActive: false,
          terminalSignal: 'conversation_identity_missing',
          assistantMessageId: snapshot.assistantMessageId,
          text: snapshot.text,
          url: snapshot.url,
          stableForMs,
          finalActionsObserved: snapshot.finalActionsObserved,
        };
      }

      return {
        ok: true,
        generationFinished: true,
        generationActive: false,
        terminalSignal: 'ui_generation_inactive_with_final_actions',
        assistantMessageId: snapshot.assistantMessageId,
        linkedUserMessageId: snapshot.linkedUserMessageId ?? userMessageId ?? null,
        assistantIdMigratedFrom: snapshot.assistantIdMigratedFrom ?? null,
        conversationId,
        text: snapshot.text,
        url: snapshot.url,
        stableForMs,
        finalActionsObserved: true,
      };
    }

    await sleep(400);
  }

  return {
    ok: false,
    generationFinished: false,
    generationActive: null,
    terminalSignal: 'result_timeout',
    assistantMessageId: lastMessageId,
    text: lastText,
    url: wc.getURL(),
    stableForMs: 0,
    finalActionsObserved: false,
  };
}


function conversationIdFromUrl(value) {
  try {
    return new URL(String(value || '')).pathname.match(/\/c\/([^/]+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function recoverMissionDelivery(
  pane,
  {
    envelopeId = null,
    missionId = null,
  } = {},
) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) {
    return { ok: false, error: 'pane_unavailable' };
  }
  const script = [
    '(() => {',
    'const envelopeId=' + JSON.stringify(envelopeId) + ';',
    'const missionId=' + JSON.stringify(missionId) + ';',
    'if (!envelopeId) return {ok:false,error:"envelope_id_required"};',
    'const observeTurnNodes=' + observeTurnNodes.toString() + ';',
    'const messages=observeTurnNodes(document);',
    'const users=messages.filter(n=>n.role==="user");',
    'const envelopeNeedle="\"envelopeId\": \""+envelopeId+"\"";',
    'const missionNeedle=missionId ? "\"missionId\": \""+missionId+"\"" : null;',
    'const matches=users.filter(n=>{const t=String(n.text||""); return t.includes("[MCF MISSION ENVELOPE]") && t.includes(envelopeNeedle) && (!missionNeedle || t.includes(missionNeedle));});',
    'if (matches.length!==1) return {ok:false,error:matches.length?"mission_delivery_anchor_ambiguous":"mission_delivery_anchor_not_found",matchCount:matches.length,url:location.href};',
    'const user=matches[0];',
    'const userMessageId=user.messageId||null;',
    'const idx=messages.indexOf(user);',
    'let baselineAssistantMessageId=null;',
    'for(let i=idx-1;i>=0;i-=1){if(messages[i].role==="assistant"){baselineAssistantMessageId=messages[i].messageId||null;break;}}',
    'return {ok:Boolean(userMessageId),recovered:true,userMessageId,baselineAssistantMessageId,url:location.href};',
    '})()',
  ].join('\n');
  return wc.executeJavaScript(script, true).catch(error => ({
    ok: false,
    error: 'mission_delivery_anchor_recovery_failed',
    detail: error?.message ?? String(error),
  }));
}


async function inspectMissionExecution(
  pane,
  {
    expectedConversationUrl = null,
    userMessageId = null,
    assistantMessageId = null,
  } = {},
) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) {
    return { ok: false, verified: false, error: 'pane_unavailable' };
  }

  const currentUrl = wc.getURL();
  const expectedConversationId = conversationIdFromUrl(expectedConversationUrl);
  const currentConversationId = conversationIdFromUrl(currentUrl);
  if (expectedConversationId && currentConversationId !== expectedConversationId) {
    return {
      ok: false,
      verified: false,
      error: 'reconciliation_conversation_mismatch',
      expectedConversationId,
      currentConversationId,
      url: currentUrl,
    };
  }

  const script = [
    '(() => {',
    'const userMessageId = ' + JSON.stringify(userMessageId) + ';',
    'const expectedAssistantMessageId = ' + JSON.stringify(assistantMessageId) + ';',
    'const visible = (el) => { if (!el) return false; const r=el.getBoundingClientRect(); const s=getComputedStyle(el); return r.width>0 && r.height>0 && s.display!=="none" && s.visibility!=="hidden"; };',
    'const stopControl = [...document.querySelectorAll("button")].find(button => {',
    '  if (!visible(button)) return false;',
    '  const aria=String(button.getAttribute("aria-label")||"");',
    '  const testId=String(button.getAttribute("data-testid")||"");',
    '  const title=String(button.title||"");',
    '  const text=String(button.innerText||"");',
    '  return /parar de responder|stop generating|stop responding|parar geração/i.test(aria+" "+title+" "+text) || /stop-button/i.test(testId);',
    '});',
    'const busyObserved = [...document.querySelectorAll("[aria-busy=true]")].some(visible);',
    'const statusText = [...document.querySelectorAll("[role=status],[aria-live],[data-state=running]")].filter(visible).map(n=>String(n.innerText||n.textContent||"")).join(" ");',
    'const activityTextObserved = /pensando|thinking|ferramenta chamada|tool called|tool use|analisando|working|processing|searching|pesquisando/i.test(statusText);',
    'const activeExecution = Boolean(stopControl || busyObserved || activityTextObserved);',
    'const observeTurnNodes=' + observeTurnNodes.toString() + ';',
    'const allMessages=observeTurnNodes(document);',
    'let userAnchorFound = userMessageId == null;',
    'let assistantAfterUser = null;',
    'if (userMessageId) {',
    '  const userIndex=allMessages.findIndex(n=>n.role==="user" && n.messageId===userMessageId);',
    '  userAnchorFound=userIndex>=0;',
    '  if (userAnchorFound) { for (let i=userIndex+1;i<allMessages.length;i+=1) { const role=allMessages[i].role; if (role==="user") break; if (role==="assistant") { assistantAfterUser=allMessages[i]; break; } } }',
    '} else if (expectedAssistantMessageId) {',
    '  assistantAfterUser=allMessages.find(n=>n.role==="assistant" && n.messageId===expectedAssistantMessageId) || null;',
    '}',
    'const observedAssistantMessageId=assistantAfterUser?.messageId||null;',
    'const assistantText=String(assistantAfterUser?.text||"").trim();',
    'const lateResultObserved=Boolean(observedAssistantMessageId && assistantText);',
    'const targetUser=userMessageId ? allMessages.find(n=>n.role==="user" && n.messageId===userMessageId) : null;',
    'const nextUser=targetUser ? allMessages.slice(allMessages.indexOf(targetUser)+1).find(n=>n.role==="user") : null;',
    'const turns=[...document.querySelectorAll("section[data-testid^=conversation-turn-], [data-turn-key]")];',
    'const startTurn=targetUser?.turnNode||null;',
    'const endTurn=nextUser?.turnNode||null;',
    'const startIdx=startTurn ? turns.indexOf(startTurn) : -1;',
    'const endIdx=endTurn ? turns.indexOf(endTurn) : turns.length;',
    'const executionText=startIdx>=0 ? turns.slice(startIdx+1,endIdx).map(n=>String(n.innerText||n.textContent||"")).join(" ") : "";',
    'const toolActivityObserved=/ferramenta chamada|tool called|tool use|usou ferramenta|executando ferramenta|running tool/i.test(executionText);',
    'return {ok:true,verified:true,activeExecution,generationActive:Boolean(stopControl),busyObserved,activityTextObserved,toolActivityObserved,userAnchorFound,lateResultObserved,assistantMessageId:observedAssistantMessageId,assistantTextLength:assistantText.length,url:location.href};',
    '})()',
  ].join('\n');

  const snapshot = await wc.executeJavaScript(script, true).catch(error => ({
    ok: false,
    verified: false,
    error: 'reconciliation_observation_failed',
    detail: error?.message ?? String(error),
  }));

  return {
    ...snapshot,
    expectedConversationId,
    currentConversationId,
    url: snapshot?.url ?? currentUrl,
  };
}

async function cancelAssistantGeneration(
  pane,
  {
    expectedConversationUrl = null,
    expectedUserMessageId = null,
    envelopeId = null,
    executionId = null,
  } = {},
) {
  const wc = getPane(pane);
  if (!wc || wc.isDestroyed()) {
    return {
      ok: false,
      requested: false,
      error: 'pane_unavailable',
      envelopeId,
      executionId,
    };
  }

  const currentUrl = wc.getURL();
  const expectedConversationId = conversationIdFromUrl(expectedConversationUrl);
  const currentConversationId = conversationIdFromUrl(currentUrl);
  if (expectedConversationId && currentConversationId !== expectedConversationId) {
    return {
      ok: false,
      requested: false,
      error: 'cancel_conversation_mismatch',
      expectedConversationId,
      currentConversationId,
      url: currentUrl,
      envelopeId,
      executionId,
    };
  }

  const clicked = await wc.executeJavaScript(
    `(() => {
      const isStopControl = ${isGenerationStopControl.toString()};
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0
          && style.display !== 'none'
          && style.visibility !== 'hidden';
      };
      const expectedUserMessageId = ${JSON.stringify(expectedUserMessageId)};
      if (expectedUserMessageId) {
        const observeTurnNodes = ${observeTurnNodes.toString()};
        const observeTurns = ${observeTurns.toString()};
        const userMessages = observeTurns(document).filter(turn => turn.role === 'user');
        const lastUserMessageId = userMessages.at(-1)?.messageId || null;
        if (lastUserMessageId !== expectedUserMessageId) {
          return {
            ok:false,
            error:'cancel_user_turn_mismatch',
            expectedUserMessageId,
            lastUserMessageId,
            url:location.href,
          };
        }
      }
      const controls = [...document.querySelectorAll('button')].filter(button =>
        visible(button) && isStopControl({
          ariaLabel: button.getAttribute('aria-label'),
          testId: button.getAttribute('data-testid'),
          title: button.title,
          text: button.innerText,
        })
      );
      if (controls.length !== 1) {
        return {
          ok:false,
          error:controls.length === 0
            ? 'generation_stop_control_not_found'
            : 'generation_stop_control_ambiguous',
          candidates:controls.length,
          url:location.href,
        };
      }
      controls[0].click();
      return {ok:true, requested:true, url:location.href};
    })()`,
    true,
  ).catch(error => ({
    ok: false,
    requested: false,
    error: 'cancel_signal_execution_failed',
    detail: error?.message ?? String(error),
  }));

  if (!clicked?.ok) {
    return {
      ...clicked,
      requested: false,
      envelopeId,
      executionId,
    };
  }

  let generationInactiveObserved = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(250);
    generationInactiveObserved = await wc.executeJavaScript(
      `(() => {
        const isStopControl = ${isGenerationStopControl.toString()};
        return ![...document.querySelectorAll('button')].some(button => {
          const rect = button.getBoundingClientRect();
          const style = getComputedStyle(button);
          if (!(rect.width > 0 && rect.height > 0)
              || style.display === 'none'
              || style.visibility === 'hidden') return false;
          return isStopControl({
            ariaLabel: button.getAttribute('aria-label'),
            testId: button.getAttribute('data-testid'),
            title: button.title,
            text: button.innerText,
          });
        });
      })()`,
      true,
    ).catch(() => false);
    if (generationInactiveObserved) break;
  }

  return {
    ok: true,
    requested: true,
    generationInactiveObserved,
    cancellationConfirmed: false,
    reconciliationRequired: true,
    url: wc.getURL(),
    envelopeId,
    executionId,
  };
}

function createPaneAgentIdentityRuntime() {
  const broker = {
    listAgents: async () => {
      const result = await runAgentSessionTool(['list']);
      return Array.isArray(result?.agents) ? result.agents : [];
    },
    showSession: async (sessionId) => runAgentSessionTool([
      'show',
      '--session',
      sessionId,
    ]),
    createSession: async ({ agentId, missionId, objective, surface }) => {
      const args = ['create', '--agent', agentId, '--surface', surface || 'dual-browser-pane'];
      if (missionId) args.push('--mission', missionId);
      if (objective) args.push('--objective', objective);
      return runAgentSessionTool(args);
    },
    markOpen: async (sessionId, chatUrl) => runAgentSessionTool([
      'mark-open',
      '--session',
      sessionId,
      ...(chatUrl ? ['--chat-url', chatUrl] : []),
    ]),
  };

  const surface = {
    getUrl: (pane) => {
      const wc = getPane(pane);
      return wc && !wc.isDestroyed() ? wc.getURL() : null;
    },
    freshConversation: freshAgentConversation,
    reconcileFreshConversation: reconcileFreshAgentConversation,
    sendMessage: async (pane, message) => {
      if (!bridge) return { ok: false, error: 'bridge_unavailable' };
      const result = await bridge.sendMessage(pane, message);
      if (!result?.ok) return result;
      const url = await waitForConversationUrl(pane);
      return { ...result, url };
    },
    waitForAssistantMarker,
    inspectIdentityBootstrap,
    waitForAssistantStart,
    waitForAssistantResult,
    recoverMissionDelivery,
    inspectMissionExecution,
    cancelAssistantGeneration,
  };

  return new PaneAgentRuntime({
    instanceId: instance.id,
    missionId: PANE_AGENT_MISSION_ID,
    broker,
    surface,
    agentBindings,
    loadState: loadPaneAgentState,
    saveState: savePaneAgentState,
    startupReady: false,
    onEvent: (event) => bridge?.publishLiveEvent(event),
  });
}

function publicAgentSession(record) {
  return {
    sessionId: record.sessionId,
    traceId: record.traceId,
    missionId: record.missionId ?? null,
    agentId: record.agentId,
    displayName: record.displayName,
    role: record.role,
    contractRef: record.contractRef,
    contractDigest: record.contractDigest,
    surface: record.surface,
    surfaceState: record.surfaceState,
    chatUrl: record.chatUrl ?? null,
    windowOpen: Boolean(record.windowOpen),
    bootstrapSent: Boolean(record.bootstrapSent),
    bootstrapError: record.bootstrapError ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

async function listAgentSessions() {
  const persisted = await runAgentSessionTool(['list-sessions', '--limit', '100']);
  const sessions = Array.isArray(persisted?.sessions) ? persisted.sessions : [];
  return sessions.map((session) => {
    const runtime = agentSessionRuntime.get(session.sessionId);
    return publicAgentSession({
      ...session,
      windowOpen: runtime ? runtime.windowOpen : false,
      bootstrapSent: runtime ? runtime.bootstrapSent : session.surfaceState === 'OPEN',
      bootstrapError: runtime?.bootstrapError ?? null,
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForChatComposer(wc, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  const probe = buildComposerPresenceProbe();
  while (Date.now() < deadline) {
    if (wc.isDestroyed()) return false;
    const found = await wc.executeJavaScript(probe, true).catch(() => false);
    if (found) return true;
    await sleep(500);
  }
  return false;
}

async function injectAgentBootstrap(wc, bootstrap) {
  const ready = await waitForChatComposer(wc);
  if (!ready) return { ok: false, error: 'chat_composer_not_found' };

  const prepared = await wc.executeJavaScript(`(() => {
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 20 && r.height > 10 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const nodes = [
      document.querySelector('#prompt-textarea'),
      document.querySelector('textarea'),
      ...document.querySelectorAll('[contenteditable="true"]')
    ].filter(Boolean);
    const el = nodes.find(visible);
    if (!el) return { ok:false, error:'chat_composer_not_found' };
    el.focus();
    if (el.isContentEditable) {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      try { document.execCommand('delete', false); } catch {}
      if ((el.innerText || '').trim()) el.textContent = '';
    } else if ('value' in el) {
      const proto = Object.getPrototypeOf(el);
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor?.set) descriptor.set.call(el, '');
      else el.value = '';
      el.dispatchEvent(new InputEvent('input', { bubbles:true, inputType:'deleteContentBackward', data:null }));
    } else {
      return { ok:false, error:'chat_composer_not_editable' };
    }
    return { ok:true };
  })()`, true);

  if (!prepared?.ok) return prepared ?? { ok: false, error: 'chat_composer_prepare_failed' };

  try {
    await wc.insertText(bootstrap);
  } catch (error) {
    return { ok: false, error: 'chat_native_insert_failed', detail: error.message };
  }

  await sleep(700);
  const typed = await wc.executeJavaScript(`(() => {
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 20 && r.height > 10 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const nodes = [
      document.querySelector('#prompt-textarea'),
      document.querySelector('textarea'),
      ...document.querySelectorAll('[contenteditable="true"]')
    ].filter(Boolean);
    const el = nodes.find(visible);
    const text = el ? String(el.innerText || el.value || '') : '';
    return {
      ok: Boolean(el) && text.includes('[MCF AGENT SESSION]'),
      length: text.length,
      hasMarker: text.includes('[MCF AGENT SESSION]')
    };
  })()`, true);

  if (!typed?.ok) return { ok: false, error: 'chat_native_insert_not_observed', typed };

  const sent = await wc.executeJavaScript(buildSendActionProbe({ blockOnActiveGeneration: false }), true);

  if (!sent?.ok) return sent ?? { ok: false, error: 'chat_send_failed' };

  const sessionId = bootstrap.match(/^session_id:\s*(\S+)/m)?.[1] || '';
  if (!sessionId) {
    return { ok: false, error: 'agent_session_id_missing', typed, sent };
  }

  const probeScript = buildAgentSessionDeliveryProbe(sessionId);
  const deadline = Date.now() + 30000;
  let lastEvidence = null;
  while (Date.now() < deadline) {
    const evidence = await wc.executeJavaScript(probeScript, true).catch(() => null);
    lastEvidence = evidence;

    if (isAgentSessionDeliveryConfirmed(evidence)) {
      return { ok: true, typed, sent, evidence };
    }
    await sleep(500);
  }

  return {
    ok: false,
    error: 'chat_conversation_not_created',
    typed,
    sent,
    evidence: lastEvidence,
  };
}

async function markAgentSessionOpen(sessionId, chatUrl) {
  try {
    return await runAgentSessionTool([
      'mark-open',
      '--session', sessionId,
      ...(chatUrl ? ['--chat-url', chatUrl] : []),
    ]);
  } catch (error) {
    emitBridgeEvent({ level: 'error', message: 'Agent Session: falha ao persistir abertura — ' + error.message });
    return null;
  }
}

async function markAgentSessionFailed(sessionId, errorMessage) {
  try {
    return await runAgentSessionTool([
      'mark-failed',
      '--session', sessionId,
      '--error', String(errorMessage || 'agent_session_open_failed').slice(0, 500),
    ]);
  } catch (error) {
    emitBridgeEvent({ level: 'error', message: 'Agent Session: falha ao persistir erro — ' + error.message });
    return null;
  }
}

function secureAgentWindow(win) {
  const wc = win.webContents;
  wc.setAudioMuted(false);
  applyWindowOpenPolicy(wc, 'persist:mcf-chatgpt');
}

async function openAgentSession({ agent, mission = null, objective = null }) {
  let created;
  try {
    const args = ['create', '--agent', agent, '--surface', 'chatgpt'];
    if (mission) args.push('--mission', mission);
    if (objective) args.push('--objective', objective);
    created = await runAgentSessionTool(args);
  } catch (error) {
    emitBridgeEvent({ level: 'error', message: 'Agent Session rejeitada: ' + error.message });
    return { ok: false, error: error.message };
  }

  if (!created?.sessionId || !created?.agentId || !created?.bootstrap) {
    return { ok: false, error: 'invalid_agent_session_record' };
  }

  const record = {
    ...created,
    windowOpen: false,
    bootstrapSent: false,
    bootstrapError: null,
  };
  agentSessionRuntime.set(created.sessionId, record);

  const win = new BrowserWindow({
    width: 1160,
    height: 820,
    minWidth: 760,
    minHeight: 560,
    title: `MCF · ${created.agentId} · Agent Session`,
    backgroundColor: '#090d12',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      partition: 'persist:mcf-chatgpt',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  secureAgentWindow(win);
  agentSessionWindows.set(created.sessionId, win);

  win.once('ready-to-show', () => {
    win.show();
    win.focus();
    record.windowOpen = true;
    record.updatedAt = new Date().toISOString();
  });

  win.on('closed', () => {
    record.windowOpen = false;
    record.surfaceState = 'CLOSED';
    record.updatedAt = new Date().toISOString();
    agentSessionWindows.delete(created.sessionId);
    emitBridgeEvent({ level: 'info', message: `Sessão de agente fechada: ${created.agentId}` });
  });

  try {
    await win.loadURL(CHATGPT_URL);
    const injected = await injectAgentBootstrap(win.webContents, created.bootstrap);
    if (!injected?.ok) {
      record.bootstrapError = injected?.error || 'bootstrap_failed';
      record.surfaceState = 'OPEN_BOOTSTRAP_FAILED';
      record.chatUrl = win.webContents.getURL();
      await markAgentSessionFailed(created.sessionId, record.bootstrapError);
      emitBridgeEvent({
        level: 'error',
        message: `Sessão ${created.agentId} aberta, mas bootstrap falhou: ${record.bootstrapError}`,
      });
      return { ok: false, error: record.bootstrapError, session: publicAgentSession(record) };
    }

    record.bootstrapSent = true;
    record.surfaceState = 'OPEN';
    record.chatUrl = win.webContents.getURL();
    record.updatedAt = new Date().toISOString();
    await markAgentSessionOpen(created.sessionId, record.chatUrl);

    emitBridgeEvent({
      level: 'ok',
      message: `Agent Session ativa: ${created.agentId} · ${created.sessionId.slice(0, 8)}`,
    });
    return { ok: true, session: publicAgentSession(record) };
  } catch (error) {
    record.bootstrapError = error.message;
    record.surfaceState = 'OPEN_FAILED';
    record.updatedAt = new Date().toISOString();
    await markAgentSessionFailed(created.sessionId, error.message);
    emitBridgeEvent({ level: 'error', message: `Agent Session ${created.agentId}: ${error.message}` });
    return { ok: false, error: error.message, session: publicAgentSession(record) };
  }
}
function paneDefaultUrl(provider) {
  if (provider === 'gemini') return WORKSPACE_URL;
  if (provider === 'web') return WEB_DEFAULT_URL;
  return CHATGPT_URL;
}

function deriveLabelForPane(provider, url = '') {
  if (provider === 'gemini') return 'Gemini';
  if (provider === 'chatgpt') return 'ChatGPT';
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./i, '').slice(0, 40) || 'Web';
  } catch {
    return 'Web';
  }
}

function panePartition(profileId, legacyId = null) {
  if (legacyId === 'chat' || profileId === 'chat-main') return 'persist:mcf-chatgpt';
  if (legacyId === 'workspace' || profileId === 'gemini-main' || profileId === 'workspace-shared') {
    return SHARED_WORKSPACE_PARTITION;
  }
  return 'persist:mcf-profile-' + profileId;
}

function syncStageOrder() {
  const allIds = paneRegistry.list().map(pane => pane.id);
  if (!allIds.length) {
    pinnedPaneId = null;
    stagePaneOrder = [];
    return;
  }
  if (!pinnedPaneId || !allIds.includes(pinnedPaneId)) {
    pinnedPaneId = allIds.includes('chat') ? 'chat' : allIds[0];
  }
  stagePaneOrder = [
    ...stagePaneOrder.filter(id => id !== pinnedPaneId && allIds.includes(id)),
    ...allIds.filter(id => id !== pinnedPaneId && !stagePaneOrder.includes(id)),
  ];
}

function windowState() {
  return {
    frameless: appliedFramelessWindow,
    maximized: Boolean(mainWindow && !mainWindow.isDestroyed()
      && (mainWindow.isMaximized() || manualMaximizedBounds)),
    resizable: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isResizable()),
  };
}

function pushWindowState() {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('browser:state', { pane: 'window', ...windowState() });
  }
}

function zoomForProfile(profileId) {
  return clampZoomFactor(paneZoomByProfile[profileId] ?? 1);
}

// Applies a zoom action to a pane, persists it per profile and mirrors it
// to every live pane sharing that profile.
function applyPaneZoom(paneId, action) {
  const id = paneRegistry.resolveId(paneId);
  if (!id) return { ok: false, error: 'pane_not_found' };
  const pane = paneRegistry.describe(id);
  const zoomFactor = nextZoomFactor(zoomForProfile(pane.profileId), action);
  if (zoomFactor === 1) delete paneZoomByProfile[pane.profileId];
  else paneZoomByProfile[pane.profileId] = zoomFactor;
  for (const other of paneRegistry.list()) {
    if (other.profileId !== pane.profileId) continue;
    const wc = getPane(other.id);
    if (wc && !wc.isDestroyed()) {
      try { wc.setZoomFactor(zoomFactor); } catch {}
    }
  }
  scheduleRuntimeStatePersist();
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('browser:state', {
      pane: 'zoom', paneId: id, profileId: pane.profileId, zoomFactor,
    });
  }
  return { ok: true, paneId: id, profileId: pane.profileId, zoomFactor };
}

function getStageState() {
  syncStageOrder();
  const capacity = stageSlotCapacity(stageMode);
  // Suspended panes occupy no grid cell (chip only).
  const liveStageIds = stagePaneOrder.filter(id => !paneRegistry.isSuspended(id));
  const visibleStageIds = liveStageIds.slice(0, capacity);
  const hiddenStageIds = stagePaneOrder.filter(id => !visibleStageIds.includes(id));
  return {
    layoutMode: 'stage',
    stageMode,
    pinnedPaneId,
    maximizedPaneId,
    stagePaneOrder: [...stagePaneOrder],
    visibleStageIds,
    hiddenStageIds,
    agentActivePaneId,
    controlOwner: bridge?.paused ? 'human' : controlOwner,
    compactChrome: controlSettings.compactChrome !== false,
    visibleBaton: controlSettings.visibleBaton !== false,
    batons: batonStore.list(),
    gridProportions: gridProportionsByMode,
    window: windowState(),
    maxPanes: MAX_PANES_PER_INSTANCE,
  };
}

function instantiatePaneView({ id, provider, profileId, url, legacyId = null }) {
  const partition = panePartition(profileId, legacyId);
  const isSharedWorkspace = partition === SHARED_WORKSPACE_PARTITION && (provider === 'web' || provider === 'gemini');
  configureSession(partition, { chat: provider === 'chatgpt', provider, workspace: legacyId === 'workspace' || isSharedWorkspace });
  const view = new WebContentsView({
    webPreferences: {
      partition,
      // Panes fora do palco nao podem ter timers/rAF estrangulados:
      // sem isso o envio fica preso em "enviando" ate um clique no painel.
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  paneViews.set(id, view);
  paneRegistry.attachView(id, view);
  paneResumedAt.set(id, Date.now());
  const applyZoom = () => {
    try { view.webContents.setZoomFactor(zoomForProfile(profileId)); } catch {}
  };
  applyZoom();
  view.webContents.on('did-finish-load', applyZoom);
  secureWebContents(id, view, partition);
  mainWindow.contentView.addChildView(view);
  view.webContents.loadURL(url).catch((error) => {
    emitBridgeEvent({ level: 'error', message: `${id}: ${error.message}` });
  });
  return view;
}

function createPaneView({ id, provider, profileId, label = '', url = '', legacyId = null, suspended = false, missionId = null, agent = null }) {
  if (!SUPPORTED_PROVIDERS.includes(provider)) throw new Error('unsupported_provider');
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(String(id || ''))) throw new Error('invalid_pane_id');
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(String(profileId || ''))) throw new Error('invalid_profile_id');
  const registeredPanes = paneRegistry.list();
  if (registeredPanes.some(pane => pane.id === id)) throw new Error('pane_already_registered');
  const partition = panePartition(profileId, legacyId);
  const isSharedWorkspace = partition === SHARED_WORKSPACE_PARTITION && (provider === 'web' || provider === 'gemini');
  if (!isSharedWorkspace && registeredPanes.some(pane => pane.profileId === profileId && pane.provider !== provider)) {
    throw new Error('profile_provider_mismatch');
  }
  if (profileId === 'chat-main' && provider !== 'chatgpt') throw new Error('profile_provider_mismatch');
  if (profileId === 'gemini-main' && provider !== 'gemini') throw new Error('profile_provider_mismatch');
  const targetUrl = normalizeRestoredUrl(url, paneDefaultUrl(provider), provider);
  paneRegistry.register({
    id, provider, profileId, partition, label: label || deriveLabelForPane(provider, targetUrl),
    initialUrl: targetUrl, view: null, suspended: suspended === true,
    missionId, agent,
  });
  if (suspended === true) return null;
  return instantiatePaneView({ id, provider, profileId, url: targetUrl, legacyId });
}

// Recreate a suspended pane's view on focus. The persistent partition
// keeps cookies/session, so the login survives suspension.
function resumePaneView(id) {
  const pane = paneRegistry.describe(id);
  if (!pane) return null;
  const existing = paneViews.get(id);
  if (existing && !existing.webContents.isDestroyed()) return existing;
  const url = normalizeRestoredUrl(pane.initialUrl, paneDefaultUrl(pane.provider), pane.provider);
  const view = instantiatePaneView({
    id, provider: pane.provider, profileId: pane.profileId, url,
    legacyId: id === 'chat' || id === 'workspace' ? id : null,
  });
  viewState[id] = { url, title: pane.label || id, loading: true, canGoBack: false, canGoForward: false };
  if (pane.missionId && pane.agent) {
    missionSessionStore.setState(pane.missionId, pane.agent, 'active', { paneId: id });
    persistMissionSessions();
  }
  emitBridgeEvent({ level: 'info', message: `Painel retomado: ${pane.label || id}` });
  return view;
}

function updateViewBounds() {
  syncStageOrder();
  const panes = paneRegistry.list();
  const result = applyPaneViewBounds({
    window: mainWindow,
    panes,
    paneViews,
    displayMode: currentDisplayMode,
    layoutMode: 'stage',
    stageMode,
    pinnedPaneId,
    maximizedPaneId,
    stagePaneIds: stagePaneOrder,
    splitRatio,
    gridProportions: gridProportionsByMode[stageMode],
    ...chromeLayoutFor(controlSettings.compactChrome !== false),
    gap: VIEW_GAP,
  });

  if (result.status === 'deferred') {
    if (lastPaneLayoutDeferral !== result.reason) {
      console.warn('[pane-layout] deferred', { reason: result.reason, width: result.width ?? null, height: result.height ?? null });
      lastPaneLayoutDeferral = result.reason;
    }
    return;
  }

  if (result.status === 'unavailable') return;
  lastPaneLayoutDeferral = null;
  // Layout nao pode desfazer a preparacao background em curso (#614):
  // painel preparado fora do palco mantem bounds reais fora da tela.
  reapplyBackgroundPaneBounds();
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;

  mainWindow.webContents.send('browser:state', {
    pane: 'layout',
    paneCount: result.paneCount,
    columns: result.columns,
    rows: result.rows,
    splitRatio: result.ratio,
    ...getStageState(),
    panes: listPaneStates(),
  });
}
function createViews() {
  const savedPanes = Array.isArray(restoredRuntimeState?.panes) ? restoredRuntimeState.panes : [];
  const saved = (id) => savedPanes.find(pane => pane?.id === id);
  const chatSaved = saved('chat');
  const workspaceSaved = saved('workspace');
  const chatUrl = normalizeRestoredUrl(chatSaved?.url || restoredRuntimeState?.chat?.url, CHATGPT_URL, 'chatgpt');
  const workspaceUrl = normalizeRestoredUrl(workspaceSaved?.url || restoredRuntimeState?.workspace?.url, WORKSPACE_URL, 'gemini');

  chatView = createPaneView({
    id: 'chat', provider: 'chatgpt', profileId: 'chat-main',
    label: 'ChatGPT · principal', url: chatUrl, legacyId: 'chat',
  });
  workspaceView = createPaneView({
    id: 'workspace', provider: 'gemini', profileId: 'gemini-main',
    label: 'Gemini · workspace', url: workspaceUrl, legacyId: 'workspace',
  });

  // Boot leve (#603): only core + pinned + visible stage panes restore
  // live; the rest restore suspended and recreate on focus.
  const bootPlan = planBootPanes({
    savedPanes,
    pinnedPaneId,
    stagePaneOrder,
    stageMode,
    lazyRestore: controlSettings.lazyRestorePanes !== false,
  });
  for (const savedPane of savedPanes) {
    if (!savedPane || ['chat', 'workspace'].includes(savedPane.id)) continue;
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(String(savedPane.id || ''))) continue;
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(String(savedPane.profileId || ''))) continue;
    if (!SUPPORTED_PROVIDERS.includes(savedPane.provider)) continue;
    try {
      createPaneView({
        id: savedPane.id,
        provider: savedPane.provider,
        profileId: savedPane.profileId,
        label: String(savedPane.label || '').slice(0, 80),
        url: savedPane.url,
        suspended: bootPlan.get(savedPane.id) === 'suspended',
        // Par incompleto no estado salvo nao pode derrubar o painel.
        missionId: normalizeMissionId(savedPane.missionId)
          && normalizeAgent(savedPane.agent)
          ? normalizeMissionId(savedPane.missionId) : null,
        agent: normalizeMissionId(savedPane.missionId)
          && normalizeAgent(savedPane.agent)
          ? normalizeAgent(savedPane.agent) : null,
      });
    } catch (error) {
      emitBridgeEvent({ level: 'error', message: `Painel restaurado ${savedPane.id}: ${error.message}` });
    }
  }
  // Relogio de idle comeca no boot: atividade anterior desconhecida nao
  // pode suspender painel recem-restaurado.
  for (const pane of paneRegistry.list()) {
    if (!paneLastUsedAt.has(pane.id)) paneLastUsedAt.set(pane.id, Date.now());
  }
  syncMissionSessionsFromPanes();
  updateViewBounds();
}

function createWindow() {
  const savedBounds = restoredWindowBounds();
  appliedFramelessWindow = controlSettings.framelessWindow !== false;
  const initialWorkArea = screen.getDisplayMatching(
    savedBounds ?? screen.getPrimaryDisplay().workArea).workArea;
  const initialMinimum = windowMinimumSize(initialWorkArea);
  mainWindow = new BrowserWindow({
    ...(savedBounds ?? {
      width: Math.min(1500, initialWorkArea.width),
      height: Math.min(920, initialWorkArea.height),
    }),
    minWidth: initialMinimum.width,
    minHeight: initialMinimum.height,
    // Frameless (etapa 2): no system title bar; the thin top bar carries
    // drag region + minimize/maximize/close. Edge resize stays native.
    frame: !appliedFramelessWindow,
    resizable: true,
    title: `MCF Multi-Chat Cockpit · ${instance.id} · ${instance.agentProfile}`,
    backgroundColor: '#090d12',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      webSecurity: true,
    },
  });

  if (restoredRuntimeState?.window?.maximized) mainWindow.maximize();

  mainWindow.loadFile(RENDERER);
  createViews();

  const captureDir = path.join(app.getPath('pictures'), 'MCF-Cockpit-Captures');
  const uploadDir = path.join(app.getPath('userData'), 'approved-uploads');
  mkdirSync(uploadDir, { recursive: true });

  paneAgentRuntime = createPaneAgentIdentityRuntime();
  // Shadow do ledger atrás de flag (arquivo em userData; rollback sem
  // restart removendo o arquivo). Sem flag/env, observador desligado.
  let ledgerShadow = null;
  try {
    const shadowFlagFile = path.join(app.getPath('userData'), 'message-ledger-shadow.enabled');
    if (process.env.MCF_LEDGER_SHADOW === '1' && !existsSync(shadowFlagFile)) {
      writeFileSync(shadowFlagFile, '1\n');
    }
    ledgerShadow = new LedgerShadowObserver({
      dbPath: path.join(app.getPath('userData'), 'message-ledger-shadow.sqlite3'),
      flagFile: shadowFlagFile,
    });
  } catch { ledgerShadow = null; }
  bridge = new LocalAgentBridge({
    ledgerShadow,
    getWorkspaceWebContents: activeWorkspaceWebContents,
    getPaneWebContents: getPane,
    getPaneProvider,
    listPanes: listPaneStates,
    openPane: createAdditionalPane,
    closePane: closeAdditionalPane,
    focusPane: focusStagePane,
    prepareBackgroundPane,
    suspendPane,
    getStageState,
    inspectPaneAuth,
    onAgentPaneActivity: notifyAgentPaneActivity,
    captureDir,
    instanceId: instance.id,
    agentProfile: instance.agentProfile,
    uploadDir,
    captureWorkspace,
    openAgentSession,
    listAgentSessions,
    listCanonicalAgents: async () => {
      const result = await runAgentSessionTool(['list']);
      return Array.isArray(result?.agents) ? result.agents : [];
    },
    getAgentIdentities: async () => paneAgentRuntime?.getIdentities() ?? [],
    bootstrapAgentIdentities: async (input) => {
      if (!paneAgentRuntime) return { ok: false, error: 'agent_identity_runtime_unavailable' };
      return paneAgentRuntime.bootstrap(input ?? {});
    },
    dispatchAgentMission: async (input) => {
      if (!paneAgentRuntime) return { ok: false, error: 'agent_identity_runtime_unavailable' };
      return paneAgentRuntime.dispatchMission(input ?? {});
    },
    listAgentReceipts: async () => paneAgentRuntime?.listReceipts() ?? [],
    listAgentMissions: async () => paneAgentRuntime?.listMissions() ?? [],
    getAgentMission: async (envelopeId) => paneAgentRuntime?.getMission(envelopeId) ?? null,
    getParentAgentMissionStatus: async (missionId) => (
      paneAgentRuntime?.getParentMissionStatus(missionId)
      ?? { parentMissionId: missionId, required: 0, completed: 0, active: 0, closable: false, blockers: [] }
    ),
    getAgentRecoveryCheckpoint: async (input) => (
      paneAgentRuntime?.getRecoveryCheckpoint(input ?? {})
      ?? { ok: false, error: 'agent_lifecycle_runtime_unavailable' }
    ),
    reconcileAgentMission: async (input) => (
      paneAgentRuntime?.reconcileMission(input ?? {})
      ?? { ok: false, error: 'agent_lifecycle_runtime_unavailable' }
    ),
    cancelAgentMission: async (input) => (
      await paneAgentRuntime?.requestMissionCancellation(input ?? {})
      ?? { ok: false, error: 'agent_lifecycle_runtime_unavailable' }
    ),
    getBaton: getBatonState,
    transferBaton,
    listMissionSessions,
    openMissionSession,
    sweepMissionSessions,
    onEvent: emitBridgeEvent,
  });

  const bridgeStartup = controlSettings.startBridgeOnLaunch
    ? bridge.start(controlSettings.preferredBridgePort)
    : Promise.resolve(bridge.getState());
  bridgeStartup
    .then(async (state) => {
      persistBridgeState(state);
      await sleep(1200);

      try {
        const recovery = await paneAgentRuntime?.recoverPersistedMissions();
        if (recovery?.recovered?.length) {
          const completed = recovery.recovered.filter(item => item.state === 'COMPLETED').length;
          const unresolved = recovery.recovered.length - completed;
          emitBridgeEvent({
            level: unresolved ? 'error' : 'ok',
            message: 'MCF Mission Recovery: '
              + completed + ' concluída(s), '
              + unresolved + ' não verificada(s).',
          });
        }

        const startupPlan = buildRestoreSafeStartupPlan(restoredRuntimeState);
        for (const pane of startupPlan.deferredPanes) {
          const agentId = agentBindings[pane]?.agentId ?? pane;
          emitBridgeEvent({
            level: 'info',
            message: 'MCF Agent Identity: bootstrap automático adiado para '
              + agentId
              + ' — conversa restaurada preservada em '
              + startupPlan.panes[pane].conversationId
              + '.',
          });
        }

        for (const pane of startupPlan.bootstrapPanes) {
          const agentId = agentBindings[pane]?.agentId;
          if (!agentId) continue;
          const bootstrap = await paneAgentRuntime?.bootstrap({ agentId }).catch((error) => ({
            ok: false,
            error: error.message,
          }));
          emitBridgeEvent({
            level: bootstrap?.ok ? 'ok' : 'error',
            message: bootstrap?.ok
              ? 'MCF Agent Identity: ' + agentId + ' READY.'
              : 'MCF Agent Identity: bootstrap incompleto para '
                + agentId
                + ' — '
                + (bootstrap?.error || 'verificar /v1/agents'),
          });
        }

        paneAgentRuntime?.markStartupReady();
        emitBridgeEvent({
          level: 'ok',
          message: 'MCF Agent Runtime: recovery concluído; conversas restauradas preservadas; missões liberadas conforme estado de identidade.',
        });
      } catch (error) {
        paneAgentRuntime?.markStartupInitializing();
        emitBridgeEvent({
          level: 'error',
          message: 'MCF Mission Recovery/startup falhou: ' + error.message,
        });
      }
    })
    .catch((error) => {
      persistBridgeState(null);
      emitBridgeEvent({ level: 'error', message: 'Agent Bridge não iniciou: ' + error.message });
    });

  // Rotating the monitor changes the work area under a running window:
  // re-clamp the minimum size so maximize can fit the portrait area,
  // then relayout the panes for the new orientation.
  const syncWindowMinimumSize = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      const area = screen.getDisplayMatching(mainWindow.getBounds()).workArea;
      const minimum = windowMinimumSize(area);
      mainWindow.setMinimumSize(minimum.width, minimum.height);
    } catch { /* display vanished mid-change; next event retries */ }
  };
  screen.on('display-metrics-changed', () => {
    syncWindowMinimumSize();
    updateViewBounds();
  });
  mainWindow.on('resize', () => { updateViewBounds(); scheduleRuntimeStatePersist(); });
  mainWindow.on('move', () => scheduleRuntimeStatePersist());
  mainWindow.on('maximize', () => { updateViewBounds(); scheduleRuntimeStatePersist(); pushWindowState(); });
  mainWindow.on('unmaximize', () => { updateViewBounds(); scheduleRuntimeStatePersist(); pushWindowState(); });
  // Retry a deferred layout after native visibility/state transitions.
  mainWindow.on('restore', () => { updateViewBounds(); pushWindowState(); });
  mainWindow.on('show', () => updateViewBounds());
  mainWindow.on('close', () => {
    try { persistRuntimeState(); } catch (error) {
      console.error('Falha ao persistir sessão no fechamento:', error.message);
    }
  });
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    mainWindow.focus();
  });

  mainWindow.on('closed', () => {
    const closingBridge = bridge;

    // Release pane IDs and view references before awaiting Bridge shutdown.
    // macOS can emit "activate" as soon as the Dock reopens the app.
    releaseClosedWindowPaneResources({ paneRegistry, paneViews });
    bridge = null;
    paneAgentRuntime = null;
    chatView = null;
    workspaceView = null;
    workspaceAuxWindow = null;
    for (const timer of paneAuthTimers.values()) clearTimeout(timer);
    paneAuthTimers.clear();
    paneAuthStates.clear();
    paneAuxWindows.clear();
    const closingAgentSessionWindows = [...agentSessionWindows.values()];
    agentSessionWindows.clear();
    mainWindow = null;

    for (const win of closingAgentSessionWindows) {
      if (win && !win.isDestroyed()) win.close();
    }

    windowTeardown = (async () => {
      try {
        const state = await closingBridge?.stop();
        persistBridgeState(state);
        return { ok: true };
      } catch (error) {
        console.error('Falha ao encerrar a Agent Bridge antes de reabrir:', error.message);
        return { ok: false, error };
      }
    })();
  });
}

function activeWorkspaceWebContents() {
  return workspaceView?.webContents ?? null;
}

function getPane(pane) {
  const id = paneRegistry.resolveId(pane);
  if (!id) return null;
  if (id === 'workspace') return activeWorkspaceWebContents();
  return paneRegistry.getWebContents(id);
}

function getPaneProvider(pane) {
  return paneRegistry.describe(pane)?.provider ?? null;
}

function listPaneStates() {
  const batons = batonStore.list();
  return paneRegistry.list().map((pane) => {
    const wc = getPane(pane.id);
    const heldBatons = batons.filter(baton => batonMatchesPane(baton, pane));
    return {
      holdsBaton: heldBatons.length > 0,
      batonMissions: heldBatons.map(baton => baton.missionId),
      id: pane.id,
      pane: pane.id,
      provider: pane.provider,
      profileId: pane.profileId,
      label: pane.label,
      missionId: pane.missionId ?? null,
      agent: pane.agent ?? null,
      lastUsedAt: paneLastUsedAt.get(pane.id) ?? null,
      resumedAt: paneResumedAt.get(pane.id) ?? null,
      suspended: pane.suspended === true,
      zoomFactor: zoomForProfile(pane.profileId),
      available: Boolean(wc && !wc.isDestroyed?.()),
      ...(wc && !wc.isDestroyed?.() ? safeState(pane.id, wc) : {
        url: pane.initialUrl || null, title: pane.label || null,
        loading: false, canGoBack: false, canGoForward: false,
      }),
    };
  });
}

function createAdditionalPane(input = {}) {
  if (paneRegistry.list().length >= MAX_PANES_PER_INSTANCE) {
    return { ok: false, error: 'pane_limit_reached', maxPanes: MAX_PANES_PER_INSTANCE };
  }
  const hasUrl = typeof input.url === 'string' && input.url.trim().length > 0;
  const provider = String(input.provider || (hasUrl ? 'web' : 'web')).trim().toLowerCase();
  if (!SUPPORTED_PROVIDERS.includes(provider)) return { ok: false, error: 'unsupported_provider' };

  const isolated = input.isolated === true;
  let profileId = String(input.profileId || '').trim().toLowerCase();
  if (!profileId) {
    if (!isolated && (provider === 'web' || provider === 'gemini')) {
      profileId = 'workspace-shared';
    } else if (!isolated && provider === 'chatgpt') {
      profileId = 'chat-main';
    } else {
      profileId = `profile-${provider}-${randomUUID().slice(0, 8)}`;
    }
  }
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(profileId)) {
    return { ok: false, error: 'invalid_profile_id' };
  }
  const rawUrl = hasUrl ? normalizeNavigation(input.url) : null;
  if (hasUrl && !rawUrl) {
    return { ok: false, error: 'invalid_url' };
  }
  const url = normalizeRestoredUrl(rawUrl || input.url, paneDefaultUrl(provider), provider);
  const id = 'pane-' + randomUUID().replaceAll('-', '').slice(0, 10);
  const label = String(input.label || deriveLabelForPane(provider, url)).trim().slice(0, 80);
  try {
    createPaneView({
      id, provider, profileId, label, url,
      missionId: normalizeMissionId(input.missionId),
      agent: normalizeAgent(input.agent),
    });
    viewState[id] = { url, title: label, loading: true, canGoBack: false, canGoForward: false };
    syncStageOrder();
    // P0 #629: abertura sem palco/foco por padrao; promover so com
    // focus:true explicito (abrir painel nao rouba a tela do Leandro).
    if (input.focus === true) {
      stagePaneOrder = [id, ...stagePaneOrder.filter(item => item !== id)];
      if (input.fromAgent) agentActivePaneId = id;
    }
    updateViewBounds();
    scheduleRuntimeStatePersist();
    emitBridgeEvent({ level: 'ok', message: `Painel criado: ${label} · ${id}` });
    return { ok: true, pane: paneRegistry.describe(id), stage: getStageState(), states: listPaneStates() };
  } catch (error) {
    return { ok: false, error: error.message || 'pane_create_failed' };
  }
}

function reapplyBackgroundPaneBounds() {
  for (const id of backgroundPreparedPanes.keys()) {
    const view = paneViews.get(id);
    if (!view || view.webContents.isDestroyed()) continue;
    const bounds = view.getBounds();
    if (bounds.width < 100 || bounds.height < 100) {
      view.setBounds(backgroundPaneBounds());
    }
  }
}

// Prepara painel para envio/leitura sem palco nem foco (#614 bugs 1-2):
// retoma suspenso (sessao/login da particao persistem) e, se fora do
// palco (bounds 0, visibility hidden), da bounds reais dentro da janela
// atras dos paineis visiveis para o composer ficar utilizavel (viewport
// real; visibility pode seguir hidden por oclusao e nao bloqueia o envio).
// restore() (refcount)
// devolve os bounds do palco via updateViewBounds.
function prepareBackgroundPane(input = {}) {
  const requested = typeof input === 'string' ? input : (input?.pane ?? input?.paneId ?? '');
  const id = paneRegistry.resolveId(requested);
  if (!id) return { ok: false, error: 'pane_not_found' };
  const wasSuspended = paneRegistry.isSuspended(id);
  if (wasSuspended) resumePaneView(id);
  const view = paneViews.get(id);
  if (!view || view.webContents.isDestroyed()) {
    return { ok: false, error: 'pane_view_unavailable', paneId: id, wasSuspended };
  }
  paneLastUsedAt.set(id, Date.now());
  const boundsBefore = view.getBounds();
  const wasHidden = boundsBefore.width < 100 || boundsBefore.height < 100;
  backgroundPreparedPanes.set(id, (backgroundPreparedPanes.get(id) || 0) + 1);
  if (wasHidden) {
    // Atras dos paineis visiveis (acima do renderer, indice 1): bounds
    // reais sem cobrir o palco e sem roubar foco.
    try { mainWindow?.contentView?.addChildView(view, 1); } catch {}
    view.setBounds(backgroundPaneBounds());
  }
  let restored = false;
  return {
    ok: true, paneId: id, background: true, wasSuspended, wasHidden,
    bounds: view.getBounds(),
    restore() {
      if (restored) return;
      restored = true;
      const refs = (backgroundPreparedPanes.get(id) || 1) - 1;
      if (refs > 0) { backgroundPreparedPanes.set(id, refs); return; }
      backgroundPreparedPanes.delete(id);
      updateViewBounds();
    },
  };
}

function focusStagePane(input = {}) {
  const requested = typeof input === 'string' ? input : (input?.pane ?? input?.paneId ?? '');
  const id = paneRegistry.resolveId(requested);
  if (!id) return { ok: false, error: 'pane_not_found' };
  paneLastUsedAt.set(id, Date.now());
  if (input?.background) {
    const prepared = prepareBackgroundPane({ pane: id });
    return { ok: prepared.ok, paneId: id, background: true,
      wasSuspended: prepared.wasSuspended === true,
      wasHidden: prepared.wasHidden === true };
  }
  if (input?.stageMode) {
    stageMode = normalizeStageMode(input.stageMode);
    maximizedPaneId = null;
  }
  if (typeof input?.maximize === 'boolean') {
    maximizedPaneId = input.maximize ? id : null;
  }
  if (input?.pin === true) {
    pinnedPaneId = id;
  } else if (id !== pinnedPaneId) {
    stagePaneOrder = [id, ...stagePaneOrder.filter(item => item !== id)];
    if (maximizedPaneId && maximizedPaneId !== id) maximizedPaneId = id;
  }
  if (input?.fromAgent) {
    agentActivePaneId = id;
  }
  if (paneRegistry.isSuspended(id)) resumePaneView(id);
  updateViewBounds();
  scheduleRuntimeStatePersist();
  return { ok: true, paneId: id, stage: getStageState(), states: listPaneStates() };
}

function pinStagePane(paneId) {
  const id = paneRegistry.resolveId(paneId);
  if (!id) return { ok: false, error: 'pane_not_found' };
  const previousPinned = pinnedPaneId;
  pinnedPaneId = id;
  stagePaneOrder = [
    ...(previousPinned && previousPinned !== id ? [previousPinned] : []),
    ...stagePaneOrder.filter(item => item !== id && item !== previousPinned),
  ];
  if (paneRegistry.isSuspended(id)) resumePaneView(id);
  updateViewBounds();
  scheduleRuntimeStatePersist();
  return { ok: true, pinnedPaneId, stage: getStageState(), states: listPaneStates() };
}

function setStageModeValue(mode) {
  const normalized = normalizeStageMode(mode);
  stageMode = normalized;
  maximizedPaneId = null;
  updateViewBounds();
  scheduleRuntimeStatePersist();
  return { ok: true, stageMode, stage: getStageState(), states: listPaneStates() };
}

function toggleMaximizePane(paneId) {
  const id = paneRegistry.resolveId(paneId);
  if (!id) return { ok: false, error: 'pane_not_found' };
  maximizedPaneId = maximizedPaneId === id ? null : id;
  if (maximizedPaneId === id && paneRegistry.isSuspended(id)) resumePaneView(id);
  updateViewBounds();
  scheduleRuntimeStatePersist();
  return { ok: true, maximizedPaneId, stage: getStageState(), states: listPaneStates() };
}

function notifyAgentPaneActivity(paneId) {
  const id = paneRegistry.resolveId(paneId);
  if (!id) return;
  paneLastUsedAt.set(id, Date.now());
  agentActivePaneId = id;
  if (id !== pinnedPaneId) {
    const visible = getStageState().visibleStageIds;
    if (!visible.includes(id)) {
      stagePaneOrder = [id, ...stagePaneOrder.filter(item => item !== id)];
    }
  }
  updateViewBounds();
}

async function probeGenerationActive(wc) {
  try {
    const probe = wc.executeJavaScript(`(() => {
      const isStopControl = ${isGenerationStopControl.toString()};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0
          && style.display !== 'none' && style.visibility !== 'hidden';
      };
      return [...document.querySelectorAll('button')].some(button =>
        visible(button) && isStopControl({
          ariaLabel: button.getAttribute('aria-label'),
          testId: button.getAttribute('data-testid'),
          title: button.title,
          text: button.innerText,
        }));
    })()`);
    return await Promise.race([
      probe,
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
  } catch {
    return null;
  }
}

function paneReconciliationRequired(id) {
  try {
    const missions = paneAgentRuntime?.listMissions?.() ?? [];
    return missions.some(mission => mission?.pane === id
      && mission?.reconciliationRequired === true);
  } catch {
    return true;
  }
}

// Manual suspension (#603): destroy the view, keep registry/profile/URL.
// Guards refuse core panes, pending reconciliation/delivery, active
// generation and open aux (OAuth) windows.
async function suspendPane(paneId, { internal = false } = {}) {
  const id = paneRegistry.resolveId(paneId);
  if (!id) return { ok: false, error: 'pane_not_found' };
  const wc = getPane(id);
  const bridgeState = bridge?.getState?.() ?? {};
  const generationActive = wc && !wc.isDestroyed()
    ? await probeGenerationActive(wc)
    : false;
  const block = suspensionBlockReason({
    paneId: id,
    suspended: paneRegistry.isSuspended(id),
    auxWindowOpen: [...(paneAuxWindows.get(id) ?? [])]
      .some(win => win && !win.isDestroyed()),
    // A propria rota /v1/panes/suspend ocupa a fila de mutacao; ela
    // nao e uma entrega em andamento (#623 revisao R1). Suspensao interna
    // do planner #629 ja roda serializada dentro da fila: idem.
    bridgeBusy: !internal && Boolean(bridgeState.busy)
      && bridgeState.currentMutation?.path !== '/v1/panes/suspend',
    queueDepth: internal ? 0 : (bridgeState.queueDepth ?? 0),
    reconciliationRequired: paneReconciliationRequired(id),
    generationActive,
    loading: Boolean(wc && !wc.isDestroyed() && wc.isLoading()),
  });
  if (block) return { ok: false, error: block, paneId: id };
  // B3 (#629): ack de missao pendente/em timeout (espera fora da fila,
  // bridge nao esta busy) tambem guarda a suspensao — suspender
  // destruiria o DOM onde o ack tardio seria reconciliado.
  if (bridge?.hasPendingDelivery?.(id)) {
    return { ok: false, error: 'pane_pending_ack', paneId: id };
  }
  const lastUrl = wc && !wc.isDestroyed() ? wc.getURL() : '';
  const view = paneViews.get(id);
  try { if (view) mainWindow?.contentView?.removeChildView(view); } catch {}
  try { if (view && !view.webContents.isDestroyed()) view.webContents.destroy(); } catch {}
  paneViews.delete(id);
  const describedBeforeSuspend = paneRegistry.describe(id);
  paneRegistry.suspend(id, normalizeRestoredUrl(lastUrl, describedBeforeSuspend?.initialUrl, describedBeforeSuspend?.provider));
  if (describedBeforeSuspend?.missionId && describedBeforeSuspend?.agent) {
    missionSessionStore.setState(
      describedBeforeSuspend.missionId, describedBeforeSuspend.agent, 'suspended',
      { paneId: id, threadUrl: normalizeThreadUrl(lastUrl) ?? undefined });
    persistMissionSessions();
  }
  const authTimer = paneAuthTimers.get(id);
  if (authTimer) clearTimeout(authTimer);
  paneAuthTimers.delete(id);
  paneAuthStates.delete(id);
  if (maximizedPaneId === id) maximizedPaneId = null;
  if (agentActivePaneId === id) agentActivePaneId = null;
  updateViewBounds();
  scheduleRuntimeStatePersist();
  emitBridgeEvent({ level: 'info', message: `Painel suspenso: ${id}` });
  return { ok: true, paneId: id, suspended: true, stage: getStageState(), states: listPaneStates() };
}

function resumePane(paneId) {
  const id = paneRegistry.resolveId(paneId);
  if (!id) return { ok: false, error: 'pane_not_found' };
  if (paneRegistry.isSuspended(id)) resumePaneView(id);
  updateViewBounds();
  scheduleRuntimeStatePersist();
  return { ok: true, paneId: id, suspended: false, stage: getStageState(), states: listPaneStates() };
}

function closeAdditionalPane(paneId) {
  const id = paneRegistry.resolveId(paneId);
  if (!id) return { ok: false, error: 'pane_not_found' };
  if (['chat', 'workspace'].includes(id)) return { ok: false, error: 'core_pane_cannot_be_closed' };
  // Fechamento sem perda (#629): a thread fica no registro para reabrir.
  const describedBeforeClose = paneRegistry.describe(id);
  if (describedBeforeClose?.missionId && describedBeforeClose?.agent) {
    const wcBeforeClose = getPane(id);
    missionSessionStore.setState(
      describedBeforeClose.missionId, describedBeforeClose.agent, 'closed',
      { paneId: id,
        threadUrl: normalizeThreadUrl(wcBeforeClose?.getURL?.())
          ?? normalizeThreadUrl(describedBeforeClose.initialUrl) ?? undefined });
    persistMissionSessions();
  }
  const view = paneViews.get(id);
  try { if (view) mainWindow?.contentView?.removeChildView(view); } catch {}
  try { if (view && !view.webContents.isDestroyed()) view.webContents.destroy(); } catch {}
  paneViews.delete(id);
  paneRegistry.unregister(id);
  delete viewState[id];
  const authTimer = paneAuthTimers.get(id);
  if (authTimer) clearTimeout(authTimer);
  paneAuthTimers.delete(id);
  paneAuthStates.delete(id);
  const auxSet = paneAuxWindows.get(id);
  if (auxSet) {
    for (const win of auxSet) {
      try { if (win && !win.isDestroyed()) win.close(); } catch {}
    }
    paneAuxWindows.delete(id);
  }
  stagePaneOrder = stagePaneOrder.filter(item => item !== id);
  if (pinnedPaneId === id) pinnedPaneId = 'chat';
  if (maximizedPaneId === id) maximizedPaneId = null;
  if (agentActivePaneId === id) agentActivePaneId = null;
  updateViewBounds();
  scheduleRuntimeStatePersist();
  emitBridgeEvent({ level: 'info', message: `Painel fechado: ${id}` });
  return { ok: true, paneId: id, stage: getStageState(), states: listPaneStates() };
}

async function captureWorkspace() {
  const wc = activeWorkspaceWebContents();
  if (!wc || wc.isDestroyed()) return { ok: false, error: 'workspace_unavailable' };
  const dir = path.join(app.getPath('pictures'), 'MCF-Cockpit-Captures');
  mkdirSync(dir, { recursive: true });
  const output = path.join(dir, `workspace-${instance.id}-${process.pid}-${Date.now()}.png`);
  const image = await wc.capturePage();
  writeFileSync(output, image.toPNG(), { mode: 0o600, flag: 'wx' });
  emitBridgeEvent({ level: 'ok', message: `Captura salva: ${output}` });
  return { ok: true, path: output };
}

function controlSettingsFile() {
  return path.join(app.getPath('userData'), 'control-settings.json');
}

function batonStateFile() {
  return path.join(app.getPath('userData'), 'baton-state.json');
}

function loadBatonState() {
  try {
    const parsed = JSON.parse(readFileSync(batonStateFile(), 'utf8'));
    if (parsed?.schema === BATON_SCHEMA) return createBatonStore(parsed);
  } catch {}
  return createBatonStore();
}

function persistBatonState() {
  atomicJson(batonStateFile(), batonStore.snapshot());
}

function getBatonState(missionId) {
  if (missionId) return { baton: batonStore.get(missionId) };
  return { batons: batonStore.list() };
}

function transferBaton(input) {
  const result = batonStore.transfer(input ?? {});
  if (!result.ok) return result;
  try { persistBatonState(); } catch (error) {
    return { ok: false, error: 'baton_persist_failed', message: error.message };
  }
  emitBridgeEvent({
    level: 'info',
    message: `Bastao ${result.baton.missionId}: ${result.baton.previousHolder || '-'} -> ${result.baton.holder}`
      + ` (revisor ${result.baton.reviewer || '-'}, aprovador ${result.baton.approver || '-'})`,
  });
  // Re-render dos chips sem roubar foco: mesmo canal 'layout' do relayout.
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('browser:state', {
      pane: 'layout', panes: listPaneStates(), ...getStageState(),
    });
  }
  return result;
}

// --- Sessoes paralelas por par (missao, agente) (#629) ---
function missionSessionsFile() {
  return path.join(app.getPath('userData'), 'mission-sessions.json');
}

function loadMissionSessions() {
  try {
    const parsed = JSON.parse(readFileSync(missionSessionsFile(), 'utf8'));
    if (parsed?.schema === MISSION_SESSIONS_SCHEMA) {
      return createMissionSessionStore(parsed);
    }
  } catch {}
  return createMissionSessionStore();
}

function persistMissionSessions() {
  try {
    atomicJson(missionSessionsFile(), missionSessionStore.snapshot());
  } catch (error) {
    emitBridgeEvent({ level: 'error', message: 'Falha ao persistir mission-sessions: ' + error.message });
  }
}

// Reconcilia registro x paineis reais: adota painel legado pelo rotulo
// padrao + perfil canonico, registra par restaurado sem entrada e
// atualiza URL/estado da thread. Divergencia vira reconciliacao, nunca
// "done" declarado. Duplicado do mesmo par fica sem adocao e o planner
// bloqueia com ambiguous_mission_pane.
function syncMissionSessionsFromPanes() {
  if (!paneRegistry.list().length) return false;
  let changed = false;
  for (const pane of paneRegistry.list()) {
    let { missionId, agent } = pane;
    if (!missionId || !agent) {
      const fromLabel = parseMissionPaneLabel(pane.label);
      if (!fromLabel || profileForAgent(fromLabel.agent) !== pane.profileId) continue;
      try {
        paneRegistry.assignMission(pane.id, fromLabel);
      } catch {
        continue;
      }
      ({ missionId, agent } = fromLabel);
      changed = true;
      emitBridgeEvent({
        level: 'info',
        message: `Sessao de missao adotada: ${pane.label} (${pane.id})`,
      });
    }
    // B2 (#629): campos missionId/agent em perfil nao canonico do
    // agente nao registram sessao — identidade e o perfil isolado.
    if (profileForAgent(agent) !== pane.profileId) continue;
    const wc = getPane(pane.id);
    const threadUrl = normalizeThreadUrl(wc?.getURL?.())
      ?? normalizeThreadUrl(pane.initialUrl);
    const previous = missionSessionStore.get(missionId, agent);
    const state = pane.suspended ? 'suspended' : 'active';
    if (!previous || previous.paneId !== pane.id || previous.state !== state
        || (isReopenableThreadUrl(threadUrl) && previous.threadUrl !== threadUrl)) {
      missionSessionStore.register({
        missionId, agent, profileId: pane.profileId, paneId: pane.id,
        threadUrl: isReopenableThreadUrl(threadUrl) ? threadUrl : previous?.threadUrl,
        state, lastUsedAt: previous?.lastUsedAt ?? null,
      });
      changed = true;
    }
  }
  const livePaneIds = new Set(paneRegistry.list().map(pane => pane.id));
  for (const entry of missionSessionStore.list()) {
    if (entry.paneId && !livePaneIds.has(entry.paneId) && entry.state !== 'closed') {
      missionSessionStore.setState(entry.missionId, entry.agent, 'closed',
        { paneId: entry.paneId, lastUsedAt: entry.lastUsedAt });
      changed = true;
    }
  }
  if (changed) persistMissionSessions();
  return changed;
}

function listMissionSessions({ missionId = null, agent = null } = {}) {
  syncMissionSessionsFromPanes();
  return missionSessionStore.list({ missionId, agent });
}

// Entrada do planner: estados reais + guardas que o main conhece.
// Geracao e sondada de verdade dentro de suspendPane; aqui vai false
// para o planner nao bloquear todo LRU, e a suspensao recusada volta
// como erro explicito da abertura (retry inteligente, sem loop).
function missionPlannerPanes() {
  const stage = getStageState();
  const visible = new Set(stage.visibleStageIds ?? []);
  return listPaneStates().map(pane => ({
    ...pane,
    pinned: pane.id === stage.pinnedPaneId,
    visible: visible.has(pane.id),
    maximized: pane.id === stage.maximizedPaneId,
    reconciliationRequired: paneReconciliationRequired(pane.id),
    // B3 (#629): ack/entrega nao resolvido na bridge guarda o painel
    // contra suspensao LRU e eviccao do planner.
    pendingDelivery: bridge?.hasPendingDelivery?.(pane.id) === true,
    loginOpen: [...(paneAuxWindows.get(pane.id) ?? [])]
      .some(win => win && !win.isDestroyed()),
    generationActive: false,
    loading: pane.loading === true,
  }));
}

async function openMissionSession(input = {}) {
  const missionId = normalizeMissionId(input.missionId ?? input.mission);
  const agent = normalizeAgent(input.agent);
  if (!missionId) return { ok: false, error: 'invalid_mission_id' };
  if (!agent) return { ok: false, error: 'invalid_agent' };
  syncMissionSessionsFromPanes();
  // Retry inteligente limitado: se a sonda real de suspensao recusar um
  // candidato (geracao/entrega que o planner nao ve), replanejar
  // excluindo o recusado, no maximo 3 tentativas. Nunca loop cego.
  const refusedSuspendPaneIds = [];
  const suspendedPaneIds = [];
  let plan = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    plan = planMissionSessionOpen({
      missionId,
      agent,
      profileId: typeof input.profileId === 'string' && input.profileId
        ? input.profileId : null,
      panes: missionPlannerPanes(),
      sessions: missionSessionStore.list(),
      excludeSuspendPaneIds: refusedSuspendPaneIds,
    });
    if (!plan.ok) return { ...plan, suspendedPaneIds, refusedSuspendPaneIds };
    let refused = null;
    for (const paneId of plan.suspendPaneIds ?? []) {
      if (suspendedPaneIds.includes(paneId)) continue;
      const result = await suspendPane(paneId, { internal: true });
      if (result.ok) suspendedPaneIds.push(paneId);
      else { refused = { paneId, error: result.error }; break; }
    }
    if (!refused) break;
    refusedSuspendPaneIds.push(refused.paneId);
    if (attempt === 2) {
      return {
        ok: false, error: 'mission_session_suspend_blocked',
        missionId, agent, paneId: refused.paneId, reason: refused.error,
        suspendedPaneIds, refusedSuspendPaneIds,
        message: `Suspensao recusada apos replanejar: ${refused.paneId}: ${refused.error}`,
      };
    }
  }

  if (plan.evictPaneId) {
    // Slot liberado fechando painel de missao suspenso; a thread dele
    // permanece no registro (closeAdditionalPane grava state=closed).
    const evicted = closeAdditionalPane(plan.evictPaneId);
    if (!evicted.ok) {
      return {
        ok: false, error: 'mission_session_evict_blocked',
        missionId, agent, paneId: plan.evictPaneId, reason: evicted.error,
        suspendedPaneIds,
      };
    }
  }

  if (plan.action === 'reuse') {
    if (plan.adopt) {
      try {
        paneRegistry.assignMission(plan.paneId, { missionId, agent });
      } catch (error) {
        return { ok: false, error: error.message, missionId, agent, paneId: plan.paneId };
      }
    }
    let wake = false;
    let wakeMs = null;
    if (plan.wake) {
      const wakeStartedAt = Date.now();
      const prepared = prepareBackgroundPane({ pane: plan.paneId });
      wakeMs = Date.now() - wakeStartedAt;
      if (!prepared.ok) {
        return {
          ok: false, error: prepared.error ?? 'pane_view_unavailable',
          missionId, agent, paneId: plan.paneId, suspendedPaneIds,
        };
      }
      wake = true;
      prepared.restore?.();
    }
    paneLastUsedAt.set(plan.paneId, Date.now());
    const pane = paneRegistry.describe(plan.paneId);
    const entry = missionSessionStore.touch(missionId, agent, {
      profileId: plan.profileId, paneId: plan.paneId, state: 'active',
      threadUrl: normalizeThreadUrl(getPane(plan.paneId)?.getURL?.())
        ?? normalizeThreadUrl(pane?.initialUrl) ?? undefined,
    }) ?? missionSessionStore.register({
      missionId, agent, profileId: plan.profileId, paneId: plan.paneId,
      state: 'active',
    });
    persistMissionSessions();
    scheduleRuntimeStatePersist();
    return {
      ok: true, action: 'reuse', reused: true, wake, wakeMs,
      missionId, agent, profileId: plan.profileId, label: plan.label,
      paneId: plan.paneId, threadUrl: entry?.threadUrl ?? null,
      suspendedPaneIds, evictedPaneId: plan.evictPaneId ?? null,
    };
  }

  const created = createAdditionalPane({
    provider: 'web',
    profileId: plan.profileId,
    label: plan.label,
    url: plan.url,
    focus: false,
    missionId,
    agent,
  });
  if (!created.ok) {
    return { ...created, missionId, agent, suspendedPaneIds };
  }
  const paneId = created.pane.id;
  paneLastUsedAt.set(paneId, Date.now());
  // Registrar antes de enviar: o dedupe vale mesmo sem URL final ainda.
  const entry = missionSessionStore.register({
    missionId, agent, profileId: plan.profileId, paneId,
    threadUrl: plan.threadUrl, state: 'active',
    lastUsedAt: new Date().toISOString(),
  });
  persistMissionSessions();
  scheduleRuntimeStatePersist();
  emitBridgeEvent({
    level: 'ok',
    message: `Sessao de missao ${plan.action === 'reopen' ? 'reaberta' : 'criada'}: ${plan.label} (${paneId})`,
  });
  return {
    ok: true, action: plan.action, reused: false, wake: false,
    missionId, agent, profileId: plan.profileId, label: plan.label,
    paneId, threadUrl: entry?.threadUrl ?? null,
    suspendedPaneIds, evictedPaneId: plan.evictPaneId ?? null,
  };
}

async function sweepMissionSessions({ dryRun = false } = {}) {
  syncMissionSessionsFromPanes();
  const candidates = planIdleSweep({
    panes: missionPlannerPanes(),
    sessions: missionSessionStore.list(),
  });
  if (dryRun) return { ok: true, dryRun: true, candidates, suspendedPaneIds: [] };
  const suspendedPaneIds = [];
  const refused = [];
  for (const paneId of candidates) {
    const result = await suspendPane(paneId, { internal: true });
    if (result.ok) suspendedPaneIds.push(paneId);
    else refused.push({ paneId, error: result.error });
  }
  return { ok: true, dryRun: false, candidates, suspendedPaneIds, refused };
}

function loadControlSettings() {
  try {
    const parsed = JSON.parse(readFileSync(controlSettingsFile(), 'utf8'));
    if (parsed?.schema === CONTROL_SETTINGS_SCHEMA) return normalizeControlSettings(parsed.settings);
    return normalizeControlSettings(parsed);
  } catch {
    return { ...DEFAULT_CONTROL_SETTINGS };
  }
}

function saveControlSettings(input) {
  const validated = validateControlSettings(input);
  if (!validated.ok) return validated;
  controlSettings = validated.settings;
  atomicJson(controlSettingsFile(), { schema: CONTROL_SETTINGS_SCHEMA, updatedAt: new Date().toISOString(), settings: controlSettings });
  const ratios = { balanced: 0.5, leandro: 0.65, mestre: 0.35 };
  splitRatio = ratios[controlSettings.defaultLayout] ?? splitRatio;
  updateViewBounds();
  return {
    ok: true,
    settings: controlSettings,
    framelessRestartRequired: controlSettings.framelessWindow !== appliedFramelessWindow,
  };
}

function handleTrusted(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error('untrusted_ipc_sender');
    }
    return handler(event, ...args);
  });
}

function localControlCatalog() {
  const state=bridge?.getState() ?? {enabled:false,paused:false,busy:false,queueDepth:0};
  const paneStates=listPaneStates().map(pane=>({
    pane:pane.id,provider:pane.provider,available:pane.available,loading:Boolean(pane.loading),
  }));
  return buildControlCatalog({bridgeState:state,paneStates});
}
handleTrusted('control:catalog', () => ({ok:true,catalog:localControlCatalog()}));
handleTrusted('control:copy-catalog', () => {
  clipboard.writeText(JSON.stringify(localControlCatalog(),null,2));
  return {ok:true,format:'application/json',containsCredentials:false};
});

handleTrusted('bridge:pause', () => {
  if (!bridge) return { enabled: false, paused: false, host: '127.0.0.1', port: null, token: null, controlOwner };
  const state = bridge.setPaused(!bridge.paused);
  controlOwner = state.paused ? 'human' : 'agent';
  if (state.paused) agentActivePaneId = null;
  persistBridgeState(state);
  updateViewBounds();
  return { ...state, controlOwner };
});

handleTrusted('bridge:takeover', async (_event, desiredOwner = null) => {
  if (!bridge) return { enabled: false, paused: false, host: '127.0.0.1', port: null, token: null, controlOwner };
  const targetOwner = desiredOwner === 'human' || desiredOwner === 'agent'
    ? desiredOwner
    : (bridge.paused ? 'agent' : 'human');

  if (targetOwner === 'human') {
    const state = bridge.setPaused(true);
    controlOwner = 'human';
    agentActivePaneId = null;
    persistBridgeState(state);
    bridge.publishLiveEvent({
      type: 'CONTROL_TAKEOVER',
      source: 'CockpitUI',
      authority: 'human',
      controlOwner: 'human',
    });
    emitBridgeEvent({ level: 'warn', message: 'Controle assumido por você (agente pausado)' });
    updateViewBounds();
    return { ...state, controlOwner };
  }

  if (!bridge.getState().enabled) {
    await bridge.start(controlSettings.preferredBridgePort);
  }
  const state = bridge.setPaused(false);
  controlOwner = 'agent';
  persistBridgeState(state);
  bridge.publishLiveEvent({
    type: 'CONTROL_HANDBACK',
    source: 'CockpitUI',
    authority: 'human',
    controlOwner: 'agent',
  });
  emitBridgeEvent({ level: 'ok', message: 'Controle devolvido ao agente' });
  updateViewBounds();
  return { ...state, controlOwner };
});

handleTrusted('layout:set-split', (_event, ratio) => {
  const n = Number(ratio);
  if (!Number.isFinite(n)) return { ok: false };
  splitRatio = Math.min(0.72, Math.max(0.28, n));
  updateViewBounds();
  scheduleRuntimeStatePersist();
  return { ok: true, splitRatio };
});

handleTrusted('layout:preset', (_event, preset) => {
  const presets = { balanced: 0.5, leandro: 0.65, mestre: 0.35 };
  if (!(preset in presets)) return { ok: false };
  splitRatio = presets[preset];
  updateViewBounds();
  scheduleRuntimeStatePersist();
  return { ok: true, splitRatio };
});

handleTrusted('browser:navigate', async (_event, pane, input) => {
  const wc = getPane(pane);
  if (!wc) return { ok: false, error: 'pane_unavailable' };
  const url = normalizeNavigation(input);
  if (!url) return { ok: false, error: 'invalid_navigation' };
  await wc.loadURL(url);
  return { ok: true, url };
});

handleTrusted('browser:action', (_event, pane, action) => {
  const wc = getPane(pane);
  if (!wc) return { ok: false, error: 'pane_unavailable' };
  const history = wc.navigationHistory;

  if (action === 'back' && history.canGoBack()) history.goBack();
  else if (action === 'forward' && history.canGoForward()) history.goForward();
  else if (action === 'reload') wc.reload();
  else if (action === 'stop') wc.stop();
  else if (action === 'home') wc.loadURL(paneDefaultUrl(getPaneProvider(pane) || (pane === 'workspace' ? 'gemini' : 'chatgpt')));
  else if (action === 'devtools') wc.openDevTools({ mode: 'detach' });
  else return { ok: false, error: 'invalid_or_unavailable_action' };

  return { ok: true };
});

handleTrusted('browser:open-external', async (_event, pane) => {
  const wc = getPane(pane);
  if (!wc) return { ok: false };
  const url = wc.getURL();
  if (!/^https?:\/\//i.test(url)) return { ok: false };
  await shell.openExternal(url);
  return { ok: true };
});

handleTrusted('browser:get-states', () => ({
  panes: listPaneStates(),
  chat: chatView ? safeState('chat', chatView.webContents) : viewState.chat,
  workspace: workspaceView ? safeState('workspace', workspaceView.webContents) : viewState.workspace,
  splitRatio,
  ...getStageState(),
}));

handleTrusted('pane:create', (_event, input) => createAdditionalPane(input ?? {}));
handleTrusted('pane:close', (_event, paneId) => closeAdditionalPane(paneId));
handleTrusted('pane:suspend', (_event, paneId) => suspendPane(paneId));
handleTrusted('pane:resume', (_event, paneId) => resumePane(paneId));
handleTrusted('pane:focus', (_event, paneId) => focusStagePane(paneId));
handleTrusted('pane:pin', (_event, paneId) => pinStagePane(paneId));
handleTrusted('pane:maximize', (_event, paneId) => toggleMaximizePane(paneId));
handleTrusted('layout:set-stage-mode', (_event, mode) => setStageModeValue(mode));
handleTrusted('layout:set-grid-proportions', (_event, input) => {
  const mode = normalizeStageMode(input?.mode || stageMode);
  if (!STAGE_MODES.includes(String(input?.mode || stageMode).trim().toLowerCase())) {
    return { ok: false, error: 'invalid_stage_mode' };
  }
  const normalized = normalizeStageGridProportions({
    ...gridProportionsByMode,
    [mode]: { columns: input?.columns, rows: input?.rows },
  });
  gridProportionsByMode = normalized;
  updateViewBounds();
  scheduleRuntimeStatePersist();
  return {
    ok: true, stageMode: mode, gridProportions: gridProportionsByMode[mode],
    stage: getStageState(), states: listPaneStates(),
  };
});
handleTrusted('pane:zoom', (_event, paneId, action) => applyPaneZoom(paneId, action));
// Window controls for the frameless top bar. Close goes through the exact
// same path as the system close button (persist state, flush sessions).
handleTrusted('window:minimize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
  mainWindow.minimize();
  return { ok: true, ...windowState() };
});
handleTrusted('window:maximize-toggle', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
  if (mainWindow.isMaximized()) {
    manualMaximizedBounds = null;
    mainWindow.unmaximize();
  } else if (manualMaximizedBounds) {
    const restore = manualMaximizedBounds;
    manualMaximizedBounds = null;
    mainWindow.setBounds(restore);
    updateViewBounds();
  } else {
    let area = null;
    try {
      area = screen.getDisplayMatching(mainWindow.getBounds()).workArea;
      const minimum = windowMinimumSize(area);
      mainWindow.setMinimumSize(minimum.width, minimum.height);
    } catch { /* keep current minimum */ }
    const before = mainWindow.getBounds();
    mainWindow.maximize();
    // Some Linux window managers ignore maximize() for this window
    // (observed on GNOME with a portrait display): fall back to filling
    // the work area manually so the panes relayout to the full screen.
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMaximized()) return;
      const now = mainWindow.getBounds();
      const filled = area && now.width >= area.width - 4 && now.height >= area.height - 4;
      if (!filled && area) {
        manualMaximizedBounds = before;
        mainWindow.setBounds(area);
        updateViewBounds();
        pushWindowState();
      }
    }, 350);
  }
  pushWindowState();
  return { ok: true, ...windowState() };
});
handleTrusted('window:close', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
  try { persistRuntimeState(); } catch {}
  mainWindow.close();
  return { ok: true };
});
handleTrusted('workspace:capture', async () => captureWorkspace());

handleTrusted('bridge:toggle', async () => {
  const state = await bridge?.toggle() ?? { enabled: false, host: '127.0.0.1', port: null, token: null };
  persistBridgeState(state);
  return state;
});
handleTrusted('bridge:get-state', () => bridge?.getState() ?? { enabled: false, host: '127.0.0.1', port: null, token: null });
handleTrusted('bridge:copy-token', () => {
  const state = bridge?.getState();
  if (!state?.enabled || !state.token) return { ok: false };
  clipboard.writeText(state.token);
  return { ok: true };
});

handleTrusted('settings:get', () => ({
  ok: true, settings: controlSettings, appliedFramelessWindow, instanceId: instance.id,
  agentProfile: instance.agentProfile, version: app.getVersion(),
}));
handleTrusted('settings:save', (_event, input) => saveControlSettings(input));
handleTrusted('layout:set-mode', (_event, mode) => {
  if (!['cockpit', 'control-center'].includes(mode)) return { ok: false, error: 'invalid_mode' };
  currentDisplayMode = mode;
  updateViewBounds();
  return { ok: true, mode: currentDisplayMode };
});
handleTrusted('bridge:get-observability', async () => {
  if (!bridge) return { schema: 'mcf-cockpit-observability/v1', capturedAt: new Date().toISOString(), bridge: { enabled: false }, panes: [], agents: [], missions: [], receipts: [], events: [] };
  return bridge.getObservabilitySnapshot({ eventLimit: controlSettings.eventLimit });
});

app.whenReady().then(() => {
  if (!ownsInstance) return;
  app.setAccessibilitySupportEnabled(true);
  controlSettings = loadControlSettings();
  batonStore = loadBatonState();
  missionSessionStore = loadMissionSessions();
  restoredRuntimeState = loadRuntimeState();
  const savedSplit = Number(restoredRuntimeState?.splitRatio);
  if (Number.isFinite(savedSplit)) splitRatio = Math.min(0.72, Math.max(0.28, savedSplit));
  if (restoredRuntimeState?.stageMode) stageMode = normalizeStageMode(restoredRuntimeState.stageMode);
  if (typeof restoredRuntimeState?.pinnedPaneId === 'string' && restoredRuntimeState.pinnedPaneId) {
    pinnedPaneId = restoredRuntimeState.pinnedPaneId;
  }
  if (Array.isArray(restoredRuntimeState?.stagePaneOrder)) {
    stagePaneOrder = restoredRuntimeState.stagePaneOrder.filter(id => typeof id === 'string');
  }
  gridProportionsByMode = normalizeStageGridProportions(restoredRuntimeState?.gridProportions);
  paneZoomByProfile = normalizePaneZoomByProfile(restoredRuntimeState?.paneZoomByProfile);
  createWindow();
});

app.on('second-instance', () => {
  if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); }
});

app.on('activate', () => {
  if (!ownsInstance || BrowserWindow.getAllWindows().length > 0 || mainWindow) return;
  void reopenAfterWindowTeardown({
    teardown: windowTeardown,
    hasOpenWindows: () => BrowserWindow.getAllWindows().length > 0,
    hasMainWindow: () => Boolean(mainWindow),
    createWindow,
    onTeardownError: (error) => {
      console.error('Falha na limpeza antes de reabrir o Cockpit:', error.message);
    },
  }).catch((error) => {
    console.error('Falha ao reabrir o Cockpit:', error.message);
  });
});

let quitAfterSessionFlush = false;
app.on('before-quit', (event) => {
  if (quitAfterSessionFlush) return;
  event.preventDefault();
  if (runtimePersistTimer) { clearTimeout(runtimePersistTimer); runtimePersistTimer = null; }
  try { persistRuntimeState(); } catch {}
  // Flush persistent Chromium storage before exit; reopening the same instance
  // ID restores cookies and site sessions without copying them across profiles.
  for (const ses of persistentBrowserSessions.values()) {
    try { ses.flushStorageData(); } catch (error) {
      console.error('Falha ao descarregar armazenamento da sessão:', error.message);
    }
  }
  Promise.allSettled([...persistentBrowserSessions.values()].map((ses) =>
    ses.cookies?.flushStore ? ses.cookies.flushStore() : Promise.resolve()
  )).then(async () => {
    await bridge?.stop().catch(() => {});
    quitAfterSessionFlush = true;
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
