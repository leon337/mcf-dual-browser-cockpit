import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { LiveAgentEventBus } from './live-agent-events.mjs';
import { isGenerationStopControl } from './generation-control.mjs';
import { observeUserTurns, observeTurns, observeTurnNodes, verifyUserTurnDelivery, findSendControl, findClickControl, sampleGenerationDOM, GenerationStallTracker } from './message-dom.mjs';
import { buildRuntimeDiscovery } from './runtime-discovery.mjs';
import { buildControlCatalog } from './control-catalog.mjs';
import { AUTH_PROBE_SCRIPT, classifyAuthSurface } from './auth-detector.mjs';
import { resolvePythonExecutable } from './paths.mjs';

const execFileAsync = promisify(execFile);

const ORCA_ATSPI_SNAPSHOT_SCRIPT = String.raw`
import json, sys
title = sys.argv[1] if len(sys.argv) > 1 else ""

try:
    import pyatspi
except Exception:
    print(json.dumps({"available": False, "error": "pyatspi_unavailable"}))
    raise SystemExit(0)

def children(node):
    try:
        count = min(max(int(node.childCount), 0), 200)
    except Exception:
        return []
    result = []
    for index in range(count):
        try:
            child = node.getChildAtIndex(index)
            if child is not None:
                result.append(child)
        except Exception:
            pass
    return result

def role_name(node):
    try:
        return str(node.getRoleName() or "")
    except Exception:
        return ""

def node_name(node, field):
    try:
        return str(getattr(node, field, "") or "")
    except Exception:
        return ""

root = pyatspi.Registry.getDesktop(0)
app = None
try:
    app_count = int(root.childCount)
except Exception:
    app_count = 0
for index in range(min(max(app_count, 0), 200)):
    try:
        candidate = root.getChildAtIndex(index)
        if candidate is not None and "mcf-dual-browser" in node_name(candidate, "name").lower():
            app = candidate
            break
    except Exception:
        pass

if app is None:
    print(json.dumps({"available": True, "matched": False, "error": "dual_browser_app_not_found", "frameCandidates": [], "nodes": []}))
    raise SystemExit(0)

frame_candidates = []
target = None
stack = [(app, 0)]
visited = 0
while stack and visited < 5000:
    node, depth = stack.pop()
    visited += 1
    role = role_name(node)
    name = node_name(node, "name")
    if role == "frame":
        if len(frame_candidates) < 30:
            frame_candidates.append(name[:200])
        if name == title:
            target = node
            break
    if depth < 50:
        for child in reversed(children(node)):
            stack.append((child, depth + 1))

if target is None:
    print(json.dumps({"available": True, "matched": False, "error": "browser_frame_not_found", "frameCandidates": frame_candidates, "nodes": []}))
    raise SystemExit(0)

nodes = []
stack = [(target, None, 0)]
while stack and len(nodes) < 1500:
    node, parent_id, depth = stack.pop()
    node_id = len(nodes) + 1
    nodes.append({
        "id": node_id,
        "parentId": parent_id,
        "role": role_name(node)[:100],
        "name": node_name(node, "name")[:1000],
        "description": node_name(node, "description")[:400],
        "depth": depth,
    })
    if depth < 50:
        for child in reversed(children(node)):
            stack.append((child, node_id, depth + 1))

print(json.dumps({
    "available": True,
    "matched": True,
    "frameName": title,
    "nodes": nodes,
    "count": len(nodes),
    "truncated": bool(stack),
    "frameCandidates": frame_candidates,
}, ensure_ascii=False))
`;

const MAX_BODY = 1024 * 1024;
const MAX_MESSAGE = 16000;

function normalizePaneTarget(value) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (['chat', 'emilly', 'emily'].includes(key)) return 'chat';
  if (['workspace', 'sophia', 'sofia'].includes(key)) return 'workspace';
  return /^[a-z0-9][a-z0-9-]{0,47}$/.test(key) ? key : null;
}

function providerDomPane(provider, fallbackPane = 'chat') {
  return provider === 'gemini' ? 'workspace'
    : provider === 'chatgpt' ? 'chat'
      : fallbackPane;
}

function messageInput(body) {
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (!message || message.length > MAX_MESSAGE) return null;
  return message;
}


function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('request_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function pageSelectorScript() {
  return `(() => {
    const esc = (v) => (globalThis.CSS?.escape ? CSS.escape(v) : String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
    const makeSelector = (el) => {
      if (!(el instanceof Element)) return null;
      if (el.id) return '#' + esc(el.id);
      const parts = [];
      let node = el;
      for (let depth = 0; node && node.nodeType === 1 && depth < 5; depth += 1) {
        let part = node.tagName.toLowerCase();
        const stableClasses = [...node.classList].filter(c => c && c.length < 48 && !/^(css-|sc-|jsx-)/.test(c)).slice(0,2);
        if (stableClasses.length) part += '.' + stableClasses.map(esc).join('.');
        const parent = node.parentElement;
        if (parent) {
          const siblings = [...parent.children].filter(x => x.tagName === node.tagName);
          if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
        }
        parts.unshift(part);
        const candidate = parts.join(' > ');
        try { if (document.querySelectorAll(candidate).length === 1) return candidate; } catch {}
        node = parent;
      }
      return parts.join(' > ');
    };
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const nodes = [...document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]')]
      .filter(visible)
      .slice(0, 250)
      .map((el, index) => {
        const r = el.getBoundingClientRect();
        return {
          index,
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || null,
          role: el.getAttribute('role') || null,
          text: (['INPUT','TEXTAREA','SELECT'].includes(el.tagName) || el.isContentEditable ? '' : (el.innerText || '')).trim().slice(0, 240),
          ariaLabel: el.getAttribute('aria-label'),
          placeholder: el.getAttribute('placeholder'),
          href: el.href || null,
          selector: makeSelector(el),
          rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
        };
      });
    return { url: location.href, title: document.title, nodes };
  })()`;
}

export class LocalAgentBridge {
  constructor({
    getWorkspaceWebContents,
    getPaneWebContents = null,
    getPaneProvider = null,
    listPanes = null,
    openPane = null,
    closePane = null,
    focusPane = null,
    getStageState = null,
    inspectPaneAuth = null,
    onAgentPaneActivity = null,
    captureDir,
    instanceId = 'principal',
    agentProfile = null,
    uploadDir = null,
    captureWorkspace = null,
    openAgentSession = null,
    listAgentSessions = null,
    listCanonicalAgents = null,
    getAgentIdentities = null,
    bootstrapAgentIdentities = null,
    dispatchAgentMission = null,
    listAgentReceipts = null,
    listAgentMissions = null,
    getAgentMission = null,
    getParentAgentMissionStatus = null,
    getAgentRecoveryCheckpoint = null,
    reconcileAgentMission = null,
    cancelAgentMission = null,
    messageComposerReadyTimeoutMs = 30000,
    messageComposerReadyPollMs = 250,
    onEvent = () => {},
    createServer = null,
  }) {
    this.getWorkspaceWebContents = getWorkspaceWebContents;
    this.createServer = typeof createServer === 'function' ? createServer : (...args) => http.createServer(...args);
    this.getPaneWebContents = typeof getPaneWebContents === 'function'
      ? getPaneWebContents
      : (pane) => pane === 'workspace' ? this.getWorkspaceWebContents?.() : null;
    this.getPaneProvider = typeof getPaneProvider === 'function' ? getPaneProvider : null;
    this.listPanes = typeof listPanes === 'function' ? listPanes : null;
    this.openPane = typeof openPane === 'function' ? openPane : null;
    this.closePane = typeof closePane === 'function' ? closePane : null;
    this.focusPane = typeof focusPane === 'function' ? focusPane : null;
    this.getStageState = typeof getStageState === 'function' ? getStageState : null;
    this.inspectPaneAuth = typeof inspectPaneAuth === 'function' ? inspectPaneAuth : null;
    this.onAgentPaneActivity = typeof onAgentPaneActivity === 'function' ? onAgentPaneActivity : null;
    this.captureDir = captureDir;
    this.instanceId = instanceId;
    this.agentProfile = agentProfile;
    this.paused = false;
    this.busy = false;
    this.mutationQueue = [];
    this.currentMutation = null;
    this.mutationQueueTimeoutMs = 20000;
    this.uploadDir = uploadDir;
    this.captureWorkspace = captureWorkspace;
    this.openAgentSession = openAgentSession;
    this.listAgentSessions = listAgentSessions;
    this.listCanonicalAgents = listCanonicalAgents;
    this.getAgentIdentities = getAgentIdentities;
    this.bootstrapAgentIdentities = bootstrapAgentIdentities;
    this.dispatchAgentMission = dispatchAgentMission;
    this.listAgentReceipts = listAgentReceipts;
    this.listAgentMissions = listAgentMissions;
    this.getAgentMission = getAgentMission;
    this.getParentAgentMissionStatus = getParentAgentMissionStatus;
    this.getAgentRecoveryCheckpoint = getAgentRecoveryCheckpoint;
    this.reconcileAgentMission = reconcileAgentMission;
    this.cancelAgentMission = cancelAgentMission;
    this.messageComposerReadyTimeoutMs = Number.isFinite(messageComposerReadyTimeoutMs)
      ? Math.max(0, Number(messageComposerReadyTimeoutMs))
      : 30000;
    this.messageComposerReadyPollMs = Number.isFinite(messageComposerReadyPollMs)
      ? Math.max(1, Number(messageComposerReadyPollMs))
      : 250;
    this.generationStalls = new GenerationStallTracker();
    this.uncertainMessageSends = new Map();
    this.debuggerLocks = new WeakMap();
    this.onEvent = onEvent;
    this.server = null;
    this.port = null;
    this.startPromise = null;
    this.stopPromise = null;
    this.token = randomBytes(24).toString('base64url');
    this.liveEvents = new LiveAgentEventBus({
      instanceId: this.instanceId,
      agentProfile: this.agentProfile,
    });
  }

  getState() {
    return {
      enabled: Boolean(this.server),
      instanceId: this.instanceId,
      agentProfile: this.agentProfile,
      paused: this.paused,
      busy: this.busy,
      queueDepth: this.mutationQueue.length,
      currentMutation: this.currentMutation,
      host: '127.0.0.1',
      port: this.port,
      token: this.server ? this.token : null,
    };
  }

  publishLiveEvent(event) {
    return this.liveEvents.publish(event);
  }

  getLiveEventSnapshot(after = 0) {
    return this.liveEvents.snapshot(after);
  }

  async getObservabilitySnapshot({ eventLimit = 50 } = {}) {
    const limit = [25, 50, 100].includes(Number(eventLimit)) ? Number(eventLimit) : 50;
    const read = async (fn) => {
      if (typeof fn !== 'function') return [];
      try { const value = await fn(); return Array.isArray(value) ? value : []; } catch { return []; }
    };
    const [rawAgents, rawMissions, rawReceipts] = await Promise.all([
      read(this.getAgentIdentities), read(this.listAgentMissions), read(this.listAgentReceipts),
    ]);
    const paneInventory = typeof this.listPanes === 'function'
      ? this.listPanes()
      : ['chat', 'workspace'].map(pane => ({ id: pane, pane, provider: pane === 'workspace' ? 'gemini' : 'chatgpt' }));
    const panes = paneInventory.map((entry) => {
      const pane = String(entry?.id || entry?.pane || '');
      const wc = this.getPaneWebContents?.(pane);
      const metadata = {
        pane,
        id: pane,
        provider: entry?.provider || this.getPaneProvider?.(pane) || null,
        profileId: entry?.profileId || null,
        label: entry?.label || null,
      };
      if (!wc || wc.isDestroyed?.()) return { ...metadata, available: false, url: null, title: null, loading: false };
      let url = null;
      try {
        const parsed = new URL(wc.getURL());
        if (['http:', 'https:'].includes(parsed.protocol)) {
          parsed.username = ''; parsed.password = ''; parsed.search = ''; parsed.hash = '';
          url = parsed.href.slice(0, 500);
        }
      } catch {}
      return { ...metadata, available: true, url, title: String(wc.getTitle?.() || '').slice(0, 240), loading: Boolean(wc.isLoading?.()) };
    });
    const agents = rawAgents.map((a) => ({
      agentId: String(a?.agentId || a?.canonicalName || 'unknown').slice(0, 100),
      role: String(a?.role || '').slice(0, 160), pane: String(a?.pane || ''),
      state: String(a?.state || 'UNKNOWN').slice(0, 60),
      handshakeVerified: Boolean(a?.handshakeVerified),
      reconciliationRequired: Boolean(a?.reconciliationRequired),
      sessionId: a?.sessionId ? String(a.sessionId).slice(0, 8) : null,
      lastError: a?.lastError ? String(a.lastError).slice(0, 240) : null,
      updatedAt: a?.updatedAt ?? null,
    }));
    const missions = rawMissions.slice(-limit).map((m) => ({
      missionId: String(m?.missionId || '').slice(0, 160),
      agentId: String(m?.agentId || '').slice(0, 100), pane: String(m?.pane || ''),
      state: String(m?.state || 'UNKNOWN').slice(0, 60), createdAt: m?.createdAt ?? null,
      updatedAt: m?.updatedAt ?? null, attemptNumber: Number(m?.attemptNumber || 1),
      reconciliationRequired: Boolean(m?.reconciliationRequired),
      lastError: m?.lastError ? String(m.lastError).slice(0, 240) : null,
    }));
    const receipts = rawReceipts.slice(-limit).reverse().map((r) => ({
      receiptId: String(r?.receiptId || '').slice(0, 80), kind: String(r?.kind || 'RECEIPT').slice(0, 100),
      status: String(r?.status || 'UNKNOWN').slice(0, 60), createdAt: r?.createdAt ?? null,
      agentId: String(r?.agent?.agentId || '').slice(0, 100),
      envelopeId: String(r?.envelope?.envelopeId || '').slice(0, 80),
    }));
    const events = (this.liveEvents?.snapshot(null)?.events || []).slice(-limit).reverse().map((e) => ({
      eventId: String(e?.eventId || '').slice(0, 120), timestamp: e?.timestamp ?? null,
      type: String(e?.type || 'EVENT').slice(0, 100), source: String(e?.source || '').slice(0, 100),
      authority: String(e?.authority || '').slice(0, 60), pane: String(e?.pane || '').slice(0, 40),
      missionId: e?.missionId ? String(e.missionId).slice(0, 160) : null,
      envelopeId: e?.envelopeId ? String(e.envelopeId).slice(0, 80) : null,
      agentId: e?.agentId ? String(e.agentId).slice(0, 100) : null,
      state: e?.state ? String(e.state).slice(0, 60) : null,
      status: e?.status ? String(e.status).slice(0, 60) : null,
    }));
    return {
      schema: 'mcf-cockpit-observability/v1', capturedAt: new Date().toISOString(),
      bridge: { enabled: Boolean(this.server), host: '127.0.0.1', port: this.port,
        instanceId: this.instanceId, agentProfile: this.agentProfile, paused: Boolean(this.paused),
        busy: Boolean(this.busy), queueDepth: this.mutationQueue.length },
      panes, agents, missions, receipts, events, eventLimit: limit,
    };
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    this.onEvent({ level: 'info', message: this.paused ? 'Novas ações pausadas; ação em curso pode terminar.' : 'Automação retomada.' });
    return this.getState();
  }

  start(preferredPort = 47831) {
    if (this.stopPromise) return this.stopPromise.then(() => this.start(preferredPort));
    if (this.server) return Promise.resolve(this.getState());
    if (this.startPromise) return this.startPromise;
    const startup = this.#startServer(preferredPort);
    this.startPromise = startup;
    startup.finally(() => { if (this.startPromise === startup) this.startPromise = null; }).catch(() => {});
    return startup;
  }

  async #startServer(preferredPort) {
    this.token = randomBytes(24).toString('base64url');
    const server = this.createServer((req, res) => this.#handle(req, res));
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    server.setTimeout(30000, socket => socket.destroy());
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(preferredPort, '127.0.0.1', () => resolve());
    }).catch(async (err) => {
      if (err?.code !== 'EADDRINUSE') throw err;
      await new Promise((resolve, reject) => {
        server.removeAllListeners('error');
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });
    });
    this.server = server;
    const address = server.address();
    this.port = typeof address === 'object' && address ? address.port : preferredPort;
    this.publishLiveEvent({ type: 'BRIDGE_STARTED', source: 'LocalAgentBridge', authority: 'infrastructure', bridge: { host: '127.0.0.1', port: this.port } });
    this.onEvent({ level: 'ok', message: 'Agent Bridge ativo em 127.0.0.1:' + this.port });
    return this.getState();
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    const stopping = (async () => {
      const pendingStartup = this.startPromise;
      if (pendingStartup) { try { await pendingStartup; } catch { /* Failed startup owns no listener. */ } }
      if (!this.server) return this.getState();
      const server = this.server;
      this.publishLiveEvent({ type: 'BRIDGE_STOPPING', source: 'LocalAgentBridge', authority: 'infrastructure', bridge: { host: '127.0.0.1', port: this.port } });
      this.liveEvents.disconnectAll();
      this.server = null;
      this.port = null;
      await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      this.onEvent({ level: 'info', message: 'Agent Bridge desativado.' });
      return this.getState();
    })();
    this.stopPromise = stopping;
    stopping.finally(() => { if (this.stopPromise === stopping) this.stopPromise = null; }).catch(() => {});
    return stopping;
  }
  toggle() {
    if (this.stopPromise) return this.stopPromise;
    return (this.server || this.startPromise) ? this.stop() : this.start();
  }
  #drainMutationQueue() {
    if (this.busy) return;

    while (this.mutationQueue.length > 0) {
      const entry = this.mutationQueue.shift();
      if (entry.timedOut || entry.req.destroyed || entry.req.aborted ||
          entry.res.destroyed) {
        entry.resolve(null);
        continue;
      }
      clearTimeout(entry.timer);

      this.busy = true;
      this.currentMutation = {
        path: entry.path,
        since: new Date().toISOString(),
        waitedMs: Date.now() - entry.queuedAt,
      };
      let released = false;
      entry.resolve(() => {
        if (released) return;
        released = true;
        this.busy = false;
        this.currentMutation = null;
        this.#drainMutationQueue();
      });
      return;
    }
  }

  // Fast, synchronous pane operations must not wait behind a long
  // mission/message mutation: on 2026-12-13 a hung POST held the queue
  // (depth 13) and every focus/send from the Vision Lab timed out as
  // "bridge unavailable" while reads kept working.
  static FAST_MUTATION_PATHS = new Set(['/v1/panes/focus']);

  #acquireMutation(req, res, path) {
    if (LocalAgentBridge.FAST_MUTATION_PATHS.has(path)) {
      return Promise.resolve(() => {});
    }
    return new Promise((resolve) => {
      const entry = { req, res, resolve, path, queuedAt: Date.now(),
                      timedOut: false, timer: null };
      entry.timer = setTimeout(() => {
        entry.timedOut = true;
        const index = this.mutationQueue.indexOf(entry);
        if (index >= 0) this.mutationQueue.splice(index, 1);
        resolve('mutation_queue_timeout');
      }, this.mutationQueueTimeoutMs);
      entry.timer.unref?.();
      this.mutationQueue.push(entry);
      this.#drainMutationQueue();
    });
  }

  #withDebugger(wc, fn) {
    const prev = this.debuggerLocks.get(wc) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      let attachedHere = false;
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach('1.3');
          attachedHere = true;
        }
        return await fn();
      } finally {
        if (attachedHere && wc.debugger.isAttached()) {
          try { wc.debugger.detach(); } catch {}
        }
      }
    });
    const tail = run.then(() => {}, () => {});
    this.debuggerLocks.set(wc, tail);
    return run;
  }

  #paneWebContents(target) {
    const pane = normalizePaneTarget(target);
    if (!pane) return { pane: null, wc: null };
    const inventory = typeof this.listPanes === 'function' ? this.listPanes() : null;
    const known = Array.isArray(inventory)
      ? inventory.some(entry => (entry?.id || entry?.pane) === pane)
      : ['chat', 'workspace'].includes(pane);
    if (!known) return { pane: null, wc: null };
    const wc = this.getPaneWebContents?.(pane) ?? null;
    if (!wc || wc.isDestroyed?.()) return { pane, wc: null };
    return { pane, wc };
  }

  #automationTarget(value) {
    const requested = value == null || value === '' ? 'workspace' : value;
    const pane = normalizePaneTarget(requested);
    if (!pane) return { ok: false, status: 400, error: 'valid_pane_required' };
    const resolved = this.#paneWebContents(pane);
    if (!resolved.pane) return { ok: false, status: 400, error: 'valid_pane_required' };
    if (!resolved.wc) return { ok: false, status: 503, error: 'pane_unavailable', pane };
    return { ok: true, pane: resolved.pane, wc: resolved.wc };
  }

  async sendMessage(target, message) {
    const pane = normalizePaneTarget(target);
    const normalizedMessage = messageInput({ message });
    if (!pane) return { ok: false, error: 'valid_message_target_required' };
    if (!normalizedMessage) return { ok: false, error: 'valid_message_required' };
    return this.#sendMessage(pane, normalizedMessage);
  }

  async getGenerationStatus(target) {
    const { pane, wc } = this.#paneWebContents(target);
    if (!pane || !wc || typeof wc.executeJavaScript !== 'function') {
      return { ok: false, error: 'generation_target_unavailable', pane };
    }
    const sample = await wc.executeJavaScript(
      `(${sampleGenerationDOM.toString()})(document)`, true
    ).catch(() => null);
    const domPane = providerDomPane(this.getPaneProvider?.(pane), pane === 'workspace' ? 'workspace' : 'chat');
    if (!sample?.url || !sample.url.startsWith(domPane === 'workspace'
      ? 'https://gemini.google.com/' : 'https://chatgpt.com/')) {
      return { ok: false, error: 'generation_snapshot_unavailable', pane };
    }
    return this.generationStalls.observe(pane, sample);
  }

  async recoverGeneration(target, { confirm = false, fingerprint = '' } = {}) {
    const { pane, wc } = this.#paneWebContents(target);
    if (!pane || !wc) return { ok: false, error: 'generation_target_unavailable', pane };
    if (confirm !== true || typeof fingerprint !== 'string' || !fingerprint) {
      return { ok: false, error: 'explicit_recovery_confirmation_required', pane };
    }
    const status = await this.getGenerationStatus(pane);
    if (!status.ok || !status.suspectedStall || status.fingerprint !== fingerprint) {
      return { ok: false, error: 'generation_recovery_not_verified', pane, status };
    }
    const clicked = await wc.executeJavaScript(`(() => {
      const fingerprint = ${JSON.stringify(fingerprint)};
      const sample = ${sampleGenerationDOM.toString()};
      const current = sample(document);
      if (!current.generationActive || current.fingerprint !== fingerprint)
        return { ok:false, error:'generation_changed_before_recovery' };
      const visible = el => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 10 && r.height > 10 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const stop = [...document.querySelectorAll('button')].find(button =>
        visible(button) && /^(parar resposta|parar de responder|stop generating|stop responding|stop response)$/i
          .test(String(button.getAttribute('aria-label') || button.title || '').trim()));
      if (!stop) return { ok:false, error:'generation_stop_control_missing' };
      stop.click();
      return { ok:true, clicked:true, url:location.href };
    })()`, true).catch(() => ({ ok: false, error: 'generation_stop_failed' }));
    if (!clicked?.ok) return { ok: false, pane, ...clicked };
    // Gemini asks for a second explicit confirmation. Only accept the exact
    // known cancellation label, never a generic confirmation button.
    await new Promise(resolve => setTimeout(resolve, 350));
    const modal = await wc.executeJavaScript(`(() => {
      const visible = el => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 10 && r.height > 10 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const text = String(document.body?.innerText || '');
      if (!text.includes('Cancelar geração de respostas?')) return { modal:false };
      const yes = [...document.querySelectorAll('button')].find(b => visible(b) &&
        String(b.innerText || b.getAttribute('aria-label') || '').trim() === 'Sim, cancelar');
      if (!yes) return { modal:true, confirmed:false };
      yes.click();
      return { modal:true, confirmed:true };
    })()`, true).catch(() => ({ modal: null, confirmed: false }));
    await new Promise(resolve => setTimeout(resolve, 450));
    this.generationStalls.clear(pane);
    const after = await this.getGenerationStatus(pane);
    return {
      ok: Boolean(after?.ok && !after.generationActive),
      pane,
      recoveryAttempted: true,
      modal,
      after,
      ...(after?.generationActive ? { error: 'generation_cancellation_not_confirmed' } : {}),
    };
  }

  async #reconcilePendingMessage(pane, wc) {
    const pending = this.uncertainMessageSends.get(pane);
    if (!pending) return { pending: false };
    if (!wc || wc.isDestroyed?.()) return { pending: true, confirmed: false };
    const probe = await wc.executeJavaScript(`(() => {
      const observe = ${observeUserTurns.toString()};
      const verify = ${verifyUserTurnDelivery.toString()};
      const pane = ${JSON.stringify(pane)};
      const domPane = ${JSON.stringify(providerDomPane(this.getPaneProvider?.(pane), pane === 'workspace' ? 'workspace' : 'chat'))};
      const baseline = ${JSON.stringify(pending.baseline)};
      const expectedMessage = ${JSON.stringify(pending.message)};
      const composer = document.querySelector('#prompt-textarea')
        || document.querySelector('textarea')
        || document.querySelector('[contenteditable="true"]');
      const composerCleared = !composer || !String(composer.innerText || composer.value || '').trim();
      return verify({
        pane: domPane, baseline, observation: observe(document, domPane),
        expectedMessage, composerCleared, url: location.href,
      });
    })()`, true).catch(() => null);
    if (probe?.sent) {
      this.uncertainMessageSends.delete(pane);
      return { pending: false, confirmed: true, recovered: true };
    }
    return { pending: true, confirmed: false };
  }

  async getMessageRecoveryStatus(target) {
    const { pane, wc } = this.#paneWebContents(target);
    if (!pane || !wc) return { ok: false, error: 'message_target_unavailable' };
    const state = await this.#reconcilePendingMessage(pane, wc);
    return {
      ok: true, pane, ...state,
      retrySafe: !state.pending && !state.confirmed,
      recoveryRequired: Boolean(state.pending),
    };
  }

  async acknowledgeUnconfirmedMessage(target, { confirm = false } = {}) {
    const { pane, wc } = this.#paneWebContents(target);
    if (!pane || !wc) return { ok: false, error: 'message_target_unavailable' };
    if (confirm !== true) return { ok: false,
      error: 'explicit_delivery_reconciliation_required', pane };
    const outcome = await this.#reconcilePendingMessage(pane, wc);
    if (outcome.confirmed) return { ok: false,
      error: 'previous_message_already_delivered', pane, resendAllowed: false };
    if (!outcome.pending) return { ok: true, pane, pending: false };
    this.uncertainMessageSends.delete(pane);
    return { ok: true, pane, pending: false, acknowledgedUncertainty: true,
      warning: 'delivery_was_not_proven_absent; operator must inspect conversation before resending' };
  }

  async #messageComposerReadiness(wc) {
    if (!wc || wc.isDestroyed?.() || typeof wc.executeJavaScript !== 'function') {
      return {
        ok: false,
        composerPresent: false,
        composerEditable: false,
        generationActive: false,
        error: 'message_target_unavailable',
      };
    }

    return wc.executeJavaScript(`(() => {
      const MCF_MESSAGE_COMPOSER_READINESS = true;
      const isStopControl = ${isGenerationStopControl.toString()};
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 20 && r.height > 10
          && s.display !== 'none'
          && s.visibility !== 'hidden';
      };
      const composer = [
        document.querySelector('#prompt-textarea'),
        document.querySelector('textarea'),
        ...document.querySelectorAll('[contenteditable="true"]'),
      ].filter(Boolean).find(visible) || null;
      const stopControl = [...document.querySelectorAll('button')].find(button =>
        visible(button) && isStopControl({
          ariaLabel: button.getAttribute('aria-label'),
          testId: button.getAttribute('data-testid'),
          title: button.title,
          text: button.innerText,
        })
      ) || null;
      const composerEditable = Boolean(composer)
        && composer.getAttribute('aria-disabled') !== 'true'
        && composer.getAttribute('contenteditable') !== 'false'
        && composer.disabled !== true
        && composer.readOnly !== true
        && (composer.isContentEditable || 'value' in composer);
      return {
        ok: Boolean(composer) && composerEditable && !stopControl,
        composerPresent: Boolean(composer),
        composerEditable,
        generationActive: Boolean(stopControl),
        stopControl: stopControl ? {
          ariaLabel: stopControl.getAttribute('aria-label') || null,
          testId: stopControl.getAttribute('data-testid') || null,
          title: stopControl.title || null,
        } : null,
      };
    })()`, true).catch(error => ({
      ok: false,
      composerPresent: false,
      composerEditable: false,
      generationActive: false,
      error: String(error?.message || error),
    }));
  }

  async #waitForMessageComposerReady(wc) {
    const deadline = Date.now() + this.messageComposerReadyTimeoutMs;
    let last = null;

    do {
      if (!wc || wc.isDestroyed?.()) {
        return { ok: false, error: 'message_target_unavailable', readiness: last };
      }

      last = await this.#messageComposerReadiness(wc);
      if (last?.ok) return { ok: true, readiness: last };
      if (Date.now() >= deadline) break;

      await new Promise(resolve => setTimeout(resolve, this.messageComposerReadyPollMs));
    } while (true);

    return {
      ok: false,
      error: last?.generationActive
        ? 'message_send_blocked_generation_active'
        : 'chat_composer_not_ready',
      readiness: last,
    };
  }

  async #cleanupComposerDraft(wc) {
    if (!wc || wc.isDestroyed?.() || typeof wc.executeJavaScript !== 'function') {
      return { ok: false, cleaned: false, error: 'draft_cleanup_target_unavailable' };
    }

    const result = await wc.executeJavaScript(`(async () => {
      const MCF_DRAFT_CLEANUP = true;
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const findComposer = () => document.querySelector('#prompt-textarea')
        || document.querySelector('textarea')
        || [...document.querySelectorAll('[contenteditable="true"]')].find(visible);
      const composer = findComposer();
      if (!composer) return { ok:true, cleaned:true, remainingLength:0, absent:true };

      const readText = () => String(
        composer.innerText
        || composer.value
        || composer.textContent
        || ''
      ).trim();

      try {
        composer.focus();
        if (composer.isContentEditable) {
          const selection = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(composer);
          selection.removeAllRanges();
          selection.addRange(range);
          try { document.execCommand('delete', false); } catch {}
          if (readText()) {
            composer.replaceChildren();
            composer.dispatchEvent(new InputEvent('input', {
              bubbles: true,
              inputType: 'deleteContentBackward',
              data: null,
            }));
          }
        } else if ('value' in composer) {
          const proto = Object.getPrototypeOf(composer);
          const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
          if (descriptor?.set) descriptor.set.call(composer, '');
          else composer.value = '';
          composer.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            inputType: 'deleteContentBackward',
            data: null,
          }));
          composer.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } catch (error) {
        return {
          ok:false,
          cleaned:false,
          error:String(error?.message || error),
          remainingLength:readText().length,
        };
      }

      await new Promise(resolve => setTimeout(resolve, 80));
      const remainingLength = readText().length;
      return {
        ok: remainingLength === 0,
        cleaned: remainingLength === 0,
        remainingLength,
      };
    })()`, true).catch(error => ({
      ok: false,
      cleaned: false,
      error: String(error?.message || error),
    }));

    return result ?? { ok: false, cleaned: false, error: 'draft_cleanup_failed' };
  }

  async #sendMessage(target, message) {
    const { pane, wc } = this.#paneWebContents(target);
    if (!pane) return { ok: false, error: 'invalid_message_target' };
    if (!wc) return { ok: false, pane, error: 'message_target_unavailable' };
    if (typeof wc.executeJavaScript !== 'function' || typeof wc.insertText !== 'function') {
      return { ok: false, pane, error: 'message_transport_unavailable' };
    }

    const unresolved = this.uncertainMessageSends.get(pane);
    if (unresolved) {
      const recovery = await this.#reconcilePendingMessage(pane, wc);
      if (recovery.confirmed && unresolved.message === message) {
        return { ok: true, pane, deliveryConfirmed: true, recovered: true,
          resent: false, url: wc.getURL?.() || null };
      }
      if (recovery.pending) {
        return { ok: false, pane, error: 'message_delivery_reconciliation_required',
          retrySafe: false, recoveryRequired: true, resent: false };
      }
    }

    const readiness = await this.#waitForMessageComposerReady(wc);
    if (!readiness?.ok) {
      return {
        ok: false,
        pane,
        error: readiness?.error ?? 'chat_composer_not_ready',
        readiness: readiness?.readiness ?? null,
      };
    }

    const provider = this.getPaneProvider?.(pane) || (pane === 'workspace' ? 'gemini' : 'chatgpt');
    const domPane = providerDomPane(provider, pane === 'workspace' ? 'workspace' : 'chat');
    const prepared = await wc.executeJavaScript(`(async () => {
      const enforceChatMode = ${provider === 'chatgpt' ? 'true' : 'false'};
      const isStopControl = ${isGenerationStopControl.toString()};
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 20 && r.height > 10 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const observe = ${observeUserTurns.toString()};
      const observation = observe(document, ${JSON.stringify(domPane)});
      const observeTurnNodes = ${observeTurnNodes.toString()};
      const observeTurns = ${observeTurns.toString()};
      const assistantMessages = observeTurns(document).filter(turn => turn.role === 'assistant');
      const baseline = {
        url: location.href,
        userMessageCount: observation.userMessageCount,
        lastUserMessageId: observation.lastUserMessageId,
        lastUserSignature: observation.lastUserSignature,
        lastAssistantMessageId: assistantMessages.at(-1)?.messageId || null,
      };
      const findComposer = () => document.querySelector('#prompt-textarea')
        || document.querySelector('textarea')
        || [...document.querySelectorAll('[contenteditable="true"]')].find(visible);
      const findModeButton = (label) => [...document.querySelectorAll('button[role="radio"]')]
        .filter(visible)
        .find(button => String(button.innerText || button.textContent || '').trim() === label);

      if (enforceChatMode) {
        let chatMode = findModeButton('Chat');
        let workMode = findModeButton('Work');
        const currentSend = document.querySelector('[data-testid="send-button"]');
        const composerBefore = findComposer();
        const chatOn = chatMode?.getAttribute('data-state') === 'on'
          || chatMode?.getAttribute('aria-checked') === 'true'
          || chatMode?.getAttribute('aria-selected') === 'true';
        const workOn = workMode?.getAttribute('data-state') === 'on'
          || workMode?.getAttribute('aria-checked') === 'true'
          || workMode?.getAttribute('aria-selected') === 'true';
        const blocked = currentSend?.getAttribute('aria-disabled') === 'true'
          || currentSend?.disabled === true;
        const needsSwitch = Boolean(chatMode) && (!chatOn || workOn || !composerBefore || blocked);

        if (needsSwitch) {
          chatMode.click();
          await new Promise(resolve => setTimeout(resolve, 900));
          chatMode = findModeButton('Chat');
          workMode = findModeButton('Work');
          const refreshedComposer = findComposer();
          const refreshedChatOn = chatMode?.getAttribute('data-state') === 'on'
            || chatMode?.getAttribute('aria-checked') === 'true'
            || chatMode?.getAttribute('aria-selected') === 'true';
          const refreshedWorkOn = workMode?.getAttribute('data-state') === 'on'
            || workMode?.getAttribute('aria-checked') === 'true'
            || workMode?.getAttribute('aria-selected') === 'true';
          if (!refreshedChatOn || refreshedWorkOn || !refreshedComposer) {
            return { ok:false, error:'chat_mode_switch_failed' };
          }
        }
      }

      const composer = findComposer();
      if (!composer) return { ok:false, error:'chat_composer_not_found' };
      const stopControl = [...document.querySelectorAll('button')].find(button =>
        visible(button) && isStopControl({
          ariaLabel: button.getAttribute('aria-label'),
          testId: button.getAttribute('data-testid'),
          title: button.title,
          text: button.innerText,
        })
      );
      if (stopControl) {
        return {
          ok:false,
          error:'message_send_blocked_generation_active',
          generationActive:true,
        };
      }
      const composerEditable = composer.getAttribute('aria-disabled') !== 'true'
        && composer.getAttribute('contenteditable') !== 'false'
        && composer.disabled !== true
        && composer.readOnly !== true
        && (composer.isContentEditable || 'value' in composer);
      if (!composerEditable) {
        return {
          ok:false,
          error:'chat_composer_not_ready',
          generationActive:false,
        };
      }

      const blockReason = (() => {
        let node = composer;
        while (node) {
          const fiberKey = Object.keys(node).find(key => key.startsWith('__reactFiber$'));
          if (fiberKey) {
            let fiber = node[fiberKey];
            let depth = 0;
            while (fiber && depth < 35) {
              const props = fiber.memoizedProps;
              const reason = props?.disableReason ?? props?.disabledReason;
              if (typeof reason === 'string' && reason) return reason;
              fiber = fiber.return;
              depth += 1;
            }
          }
          node = node.parentElement;
        }
        return null;
      })();
      if (blockReason === 'rate_limit_hard_block') return { ok:false, error:blockReason };

      composer.focus();
      if (composer.isContentEditable) {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(composer);
        selection.removeAllRanges();
        selection.addRange(range);
        try { document.execCommand('delete', false); } catch {}
        if ((composer.innerText || '').trim()) composer.textContent = '';
      } else if ('value' in composer) {
        const proto = Object.getPrototypeOf(composer);
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        if (descriptor?.set) descriptor.set.call(composer, '');
        else composer.value = '';
        composer.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          inputType: 'deleteContentBackward',
          data: null,
        }));
      } else {
        return { ok:false, error:'chat_composer_not_editable' };
      }
      return { ok:true, baseline };
    })()`, true);

    if (!prepared?.ok) return { ok: false, pane, error: prepared?.error || 'message_prepare_failed' };

    try {
      await wc.insertText(message);
    } catch (error) {
      return {
        ok: false,
        pane,
        error: 'message_native_insert_failed',
        detail: String(error?.message || error),
      };
    }
    await new Promise(resolve => setTimeout(resolve, 120));

    const typed = await wc.executeJavaScript(`(() => {
      const MCF_MESSAGE_INSERT_VERIFICATION = true;
      const expected = ${JSON.stringify(message)};
      const composer = document.querySelector('#prompt-textarea')
        || document.querySelector('textarea')
        || document.querySelector('[contenteditable="true"]');
      const normalize = value => String(value || '').replace(/\\s+/g, ' ').trim();
      const actual = composer
        ? normalize(composer.innerText || composer.value || composer.textContent || '')
        : '';
      const normalizedExpected = normalize(expected);
      return {
        ok: Boolean(composer) && actual === normalizedExpected,
        composerPresent: Boolean(composer),
        actualLength: actual.length,
        expectedLength: normalizedExpected.length,
      };
    })()`, true).catch(error => ({
      ok: false,
      composerPresent: false,
      actualLength: null,
      expectedLength: null,
      error: String(error?.message || error),
    }));

    if (!typed?.ok) {
      return {
        ok: false,
        pane,
        error: 'message_native_insert_not_observed',
        typed,
      };
    }

    const sent = await wc.executeJavaScript(`(() => {
      const isStopControl = ${isGenerationStopControl.toString()};
      const findSend = ${findSendControl.toString()};
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 10 && r.height > 10 && s.display !== 'none'
          && s.visibility !== 'hidden'
          && r.bottom > 0 && r.right > 0
          && r.top < innerHeight && r.left < innerWidth;
      };
      const buttons = [...document.querySelectorAll('button')].filter(visible);
      const stopControl = buttons.find(button => isStopControl({
        ariaLabel: button.getAttribute('aria-label'),
        testId: button.getAttribute('data-testid'),
        title: button.title,
        text: button.innerText,
      }));
      if (stopControl) {
        return { ok:false, error:'message_send_blocked_generation_active' };
      }
      const send = findSend(document);
      if (send && !send.disabled) {
        send.click();
        return { ok:true, method:'button' };
      }
      const composer = document.querySelector('#prompt-textarea')
        || document.querySelector('textarea')
        || [...document.querySelectorAll('[contenteditable="true"]')].find(visible);
      const form = composer?.closest('form');
      if (form?.requestSubmit) {
        form.requestSubmit();
        return { ok:true, method:'form' };
      }
      return { ok:false, error:'chat_send_control_not_found' };
    })()`, true);

    if (!sent?.ok) {
      const cleanup = await this.#cleanupComposerDraft(wc);
      return {
        ok: false,
        pane,
        error: sent?.error || 'message_send_failed',
        cleanup,
      };
    }

    const baselineUrl = typeof prepared?.baseline?.url === 'string'
      ? prepared.baseline.url
      : (typeof wc.getURL === 'function' ? wc.getURL() : '');
    const baselineUserMessageCount = Number.isFinite(prepared?.baseline?.userMessageCount)
      ? Number(prepared.baseline.userMessageCount)
      : 0;
    const baselineLastUserMessageId = prepared?.baseline?.lastUserMessageId ?? null;
    const baselineLastUserSignature = prepared?.baseline?.lastUserSignature ?? null;
    const baselineLastAssistantMessageId = prepared?.baseline?.lastAssistantMessageId ?? null;

    let verification = null;
    // Web panes (Muse) navigate/render the new turn slower than the old
    // 20x150ms window; success breaks out early, so wait as long as Gemini.
    for (let attempt = 0; attempt < 55; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 150));
      verification = await wc.executeJavaScript(`(() => {
        const baselineUrl = ${JSON.stringify(baselineUrl)};
        const expectedMessage = ${JSON.stringify(message)};
        const baselineUserMessageCount = ${baselineUserMessageCount};
        const baselineLastUserMessageId = ${JSON.stringify(baselineLastUserMessageId)};
        const baselineLastAssistantMessageId = ${JSON.stringify(baselineLastAssistantMessageId)};
        const baselineLastUserSignature = ${JSON.stringify(baselineLastUserSignature)};
        const pane = ${JSON.stringify(pane)};
        const domPane = ${JSON.stringify(domPane)};
        const observe = ${observeUserTurns.toString()};
        const verify = ${verifyUserTurnDelivery.toString()};
        const composer = document.querySelector('#prompt-textarea')
          || document.querySelector('textarea')
          || document.querySelector('[contenteditable="true"]');
        const text = composer ? String(composer.innerText || composer.value || '').trim() : '';
        const url = location.href;
        const observation = observe(document, domPane);
        const observeTurnNodes = ${observeTurnNodes.toString()};
        const observeTurns = ${observeTurns.toString()};
        const assistantMessages = observeTurns(document).filter(turn => turn.role === 'assistant');
        const lastAssistantMessageId = assistantMessages.at(-1)?.messageId || null;
        const composerCleared = !composer || text.length === 0;
        const check = verify({
          pane: domPane,
          baseline: {
            url: baselineUrl,
            userMessageCount: baselineUserMessageCount,
            lastUserMessageId: baselineLastUserMessageId,
            lastUserSignature: baselineLastUserSignature,
          },
          observation,
          expectedMessage,
          composerCleared,
          url,
        });
        const { sent, conversationAdvanced, messageMatchesLastUserTurn,
          conversationBindingPreserved } = check;
        return {
          ok: true,
          composerCleared,
          conversationAdvanced,
          messageMatchesLastUserTurn,
          conversationBindingPreserved,
          sent,
          url,
          userMessageCount: observation.userMessageCount,
          lastUserMessageId: observation.lastUserMessageId,
          lastAssistantMessageId,
          baselineLastAssistantMessageId,
        };
      })()`, true).catch(() => null);
      if (verification?.sent && verification?.messageMatchesLastUserTurn === true) break;
    }

    if (!verification?.sent || verification?.messageMatchesLastUserTurn !== true) {
      // A click may have reached Gemini even if its Angular view updated too
      // late to confirm. Never blindly resend a possibly delivered message.
      this.uncertainMessageSends.set(pane, {
        message, baseline: prepared.baseline, observedAt: Date.now(),
      });
      const cleanup = await this.#cleanupComposerDraft(wc);
      return {
        ok: false,
        pane,
        error: 'message_send_unconfirmed',
        retrySafe: false,
        recoveryRequired: true,
        method: sent.method ?? null,
        verification,
        cleanup,
      };
    }

    await new Promise(resolve => setTimeout(resolve, 500));
    const postSend = await wc.executeJavaScript(`(() => {
      const expected = ${JSON.stringify(message)};
      const composer = document.querySelector('#prompt-textarea')
        || document.querySelector('textarea')
        || document.querySelector('[contenteditable="true"]');
      const text = composer ? String(composer.innerText || composer.value || composer.textContent || '').trim() : '';
      const normalize = value => String(value || '').replace(/\\s+/g, ' ').trim();
      const normalizedText = normalize(text);
      const normalizedExpected = normalize(expected);
      const expectedProbe = normalizedExpected.slice(0, 180);
      const automationResidual = Boolean(normalizedText) && (
        normalizedText === normalizedExpected
        || (expectedProbe && normalizedText.includes(expectedProbe))
        || /MCF MISSION|parentMissionId|MCF-AGENT-LIFECYCLE|MCF_AGENT_|MCF_MISSION_/i.test(normalizedText)
      );
      return {
        ok: true,
        composerEmpty: normalizedText.length === 0,
        composerTextLength: normalizedText.length,
        automationResidual,
      };
    })()`, true).catch(error => ({
      ok: false,
      composerEmpty: false,
      composerTextLength: null,
      automationResidual: false,
      error: String(error?.message || error),
    }));

    let postSendCleanup = null;
    if (!postSend?.composerEmpty) {
      if (postSend?.automationResidual) {
        postSendCleanup = await this.#cleanupComposerDraft(wc);
        if (!postSendCleanup?.cleaned) {
          return {
            ok: false,
            pane,
            error: 'message_postsend_draft_cleanup_failed',
            method: sent.method ?? null,
            verification,
            postSend,
            cleanup: postSendCleanup,
          };
        }
      } else {
        return {
          ok: false,
          pane,
          error: 'message_postsend_draft_present',
          method: sent.method ?? null,
          verification,
          postSend,
          cleanup: {
            cleaned: false,
            preserved: true,
            reason: 'unrecognized_draft_preserved',
          },
        };
      }
    }

    this.onEvent({ level: 'ok', message: 'Bridge enviou mensagem confirmada para ' + pane + '.' });
    return {
      ok: true,
      pane,
      method: sent.method ?? null,
      deliveryConfirmed: true,
      composerCleared: Boolean(verification.composerCleared),
      conversationAdvanced: Boolean(verification.conversationAdvanced),
      userMessageCount: verification.userMessageCount ?? null,
      userMessageId: verification.lastUserMessageId ?? null,
      baselineAssistantMessageId: verification.baselineLastAssistantMessageId ?? null,
      postSendStable: Boolean(postSend?.composerEmpty || postSendCleanup?.cleaned),
      postSendCleanup,
      url: verification.url ?? (typeof wc.getURL === 'function' ? wc.getURL() : null),
      title: typeof wc.getTitle === 'function' ? wc.getTitle() : null,
    };
  }

  async #handle(req, res) {
    let releaseMutation = null;
    try {
      if (req.headers.host !== `127.0.0.1:${this.port}` && req.headers.host !== `localhost:${this.port}`) {
        return json(res, 403, { ok: false, error: 'invalid_host' });
      }
      if (req.headers.origin) {
        return json(res, 403, { ok: false, error: 'browser_origin_not_allowed' });
      }

      const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && requestUrl.pathname === '/health') {
        return json(res, 200, { ok: true, service: 'mcf-dual-browser-agent-bridge', version: 1 });
      }

      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${this.token}`) {
        return json(res, 401, { ok: false, error: 'unauthorized' });
      }

      const liveSnapshotRoute = req.method === 'GET'
        && ['/v1/live/snapshot', '/v1/events/snapshot'].includes(requestUrl.pathname);
      const liveStreamRoute = req.method === 'GET'
        && ['/v1/live/stream', '/v1/events'].includes(requestUrl.pathname);
      const liveRoute = liveSnapshotRoute || liveStreamRoute;
      const requestedInstance = req.headers['x-mcf-instance'];

      if (liveRoute && !requestedInstance) {
        return json(res, 400, { ok: false, error: 'instance_header_required' });
      }
      if (requestedInstance && requestedInstance !== this.instanceId) {
        return json(res, 409, { ok: false, error: 'instance_mismatch' });
      }
      res.setHeader('x-mcf-instance', this.instanceId);

      if (liveSnapshotRoute) {
        const after = requestUrl.searchParams.get('after')
          ?? req.headers['last-event-id']
          ?? null;
        const eventSnapshot = this.getLiveEventSnapshot(after);
        const [agents, missions] = await Promise.all([
          typeof this.getAgentIdentities === 'function' ? this.getAgentIdentities() : [],
          typeof this.listAgentMissions === 'function' ? this.listAgentMissions() : [],
        ]);
        return json(res, 200, {
          ok: true,
          ...eventSnapshot,
          agents,
          missions,
        });
      }

      if (liveStreamRoute) {
        const accept = String(req.headers.accept || '').toLowerCase();
        if (!accept.split(',').some(item => item.trim().startsWith('text/event-stream'))) {
          return json(res, 406, { ok: false, error: 'event_stream_accept_required' });
        }
        const after = requestUrl.searchParams.get('after')
          ?? req.headers['last-event-id']
          ?? null;
        this.liveEvents.attach(req, res, { after });
        return;
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/control-catalog') {
        const paneInventory = typeof this.listPanes === 'function'
          ? this.listPanes()
          : ['chat', 'workspace'].map(pane => ({ id: pane, pane }));
        const paneStates = paneInventory.map(entry => {
          const pane = String(entry?.id || entry?.pane || '');
          const wc = this.getPaneWebContents?.(pane);
          return {
            pane, id: pane, provider: entry?.provider || this.getPaneProvider?.(pane) || null,
            available: Boolean(wc && !wc.isDestroyed?.()), loading: Boolean(wc?.isLoading?.()),
          };
        });
        return json(res, 200, {ok:true,catalog:buildControlCatalog({
          bridgeState:{...this.getState(),busy:this.busy,queueDepth:this.mutationQueue.length},
          paneStates,
        })});
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/discovery') {
        const warnings = [];
        const read = async (source, fn) => {
          if (typeof fn !== 'function') {
            warnings.push({ source, error: 'unavailable' });
            return [];
          }
          try {
            const value = await fn();
            return Array.isArray(value) ? value : [];
          } catch (error) {
            warnings.push({
              source,
              error: String(error?.message || error || 'unknown_error'),
            });
            return [];
          }
        };

        const [paneAgents, agentSessions, canonicalAgents] = await Promise.all([
          read('paneAgents', this.getAgentIdentities),
          read('agentSessions', this.listAgentSessions),
          read('canonicalAgents', this.listCanonicalAgents),
        ]);

        const paneInventory = typeof this.listPanes === 'function'
          ? this.listPanes()
          : ['chat', 'workspace'].map(pane => ({ id: pane, pane }));
        const paneStates = paneInventory.map((entry) => {
          const pane = String(entry?.id || entry?.pane || '');
          const wc = this.getPaneWebContents?.(pane);
          const metadata = {
            pane, id: pane,
            provider: entry?.provider || this.getPaneProvider?.(pane) || null,
            profileId: entry?.profileId || null,
            label: entry?.label || null,
          };
          if (!wc || wc.isDestroyed?.()) return { ...metadata, url: null, title: null, loading: false };
          return {
            ...metadata,
            url: typeof wc.getURL === 'function' ? wc.getURL() : null,
            title: typeof wc.getTitle === 'function' ? wc.getTitle() : null,
            loading: typeof wc.isLoading === 'function' ? wc.isLoading() : false,
          };
        });

        const discovery = buildRuntimeDiscovery({
          instanceId: this.instanceId,
          agentProfile: this.agentProfile,
          paused: this.paused,
          busy: this.busy,
          queueDepth: this.mutationQueue.length,
          paneAgents,
          paneStates,
          agentSessions,
          canonicalAgents,
          warnings,
        });
        return json(res, 200, { ok: true, discovery });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/panes') {
        const panes = typeof this.listPanes === 'function' ? this.listPanes() : [];
        const stage = typeof this.getStageState === 'function' ? this.getStageState() : {};
        return json(res, 200, { ok: true, instanceId: this.instanceId, ...stage, panes });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/auth-status') {
        const requested = requestUrl.searchParams.get('pane');
        const inspectSingle = async (paneId) => {
          if (typeof this.inspectPaneAuth === 'function') {
            return this.inspectPaneAuth(paneId);
          }
          const wc = this.getPaneWebContents?.(paneId);
          if (!wc || wc.isDestroyed?.()) {
            return classifyAuthSurface({ url: '', title: '' });
          }
          let probe = { url: wc.getURL?.() || '', title: wc.getTitle?.() || '' };
          try {
            const evaluated = await wc.executeJavaScript?.(AUTH_PROBE_SCRIPT, true);
            if (evaluated && typeof evaluated === 'object') probe = evaluated;
          } catch {}
          return classifyAuthSurface(probe);
        };

        if (requested && requested.toLowerCase() !== 'all') {
          const target = this.#automationTarget(requested);
          if (!target.ok) {
            return json(res, target.status, {
              ok: false,
              error: target.error,
              ...(target.pane ? { pane: target.pane } : {}),
            });
          }
          const auth = await inspectSingle(target.pane);
          return json(res, 200, { ok: true, instanceId: this.instanceId, pane: target.pane, auth });
        }

        const paneInventory = typeof this.listPanes === 'function'
          ? this.listPanes()
          : ['chat', 'workspace'].map(pane => ({ id: pane, pane }));
        const panes = await Promise.all(paneInventory.map(async (entry) => {
          const paneId = String(entry?.id || entry?.pane || '');
          const auth = await inspectSingle(paneId);
          return {
            pane: paneId,
            label: entry?.label || null,
            provider: entry?.provider || this.getPaneProvider?.(paneId) || null,
            ...auth,
          };
        }));
        return json(res, 200, { ok: true, instanceId: this.instanceId, panes });
      }

      if (req.method === 'POST') {
        if (this.paused) return json(res, 423, { ok: false, error: 'automation_paused' });

        const previousSocketTimeout = req.socket?.timeout ?? 30000;
        if (req.socket && !req.socket.destroyed) req.socket.setTimeout(0);
        releaseMutation = await this.#acquireMutation(
          req, res, requestUrl.pathname);
        if (req.socket && !req.socket.destroyed) req.socket.setTimeout(previousSocketTimeout);

        if (!releaseMutation) return;
        if (releaseMutation === 'mutation_queue_timeout') {
          releaseMutation = null;
          return json(res, 503, {
            ok: false, error: 'mutation_queue_timeout',
            queueDepth: this.mutationQueue.length,
            currentMutation: this.currentMutation,
          });
        }
        if (this.paused) return json(res, 423, { ok: false, error: 'automation_paused' });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/panes/open') {
        if (typeof this.openPane !== 'function') {
          return json(res, 503, { ok: false, error: 'pane_management_unavailable' });
        }
        const body = await readJson(req);
        const result = await this.openPane({ ...(body ?? {}), fromAgent: true });
        if (result?.ok && result?.pane?.id && typeof this.onAgentPaneActivity === 'function') {
          this.onAgentPaneActivity(result.pane.id);
        }
        const status = result?.ok
          ? 201
          : result?.error === 'pane_limit_reached'
            ? 409
            : 400;
        return json(res, status, result ?? { ok: false, error: 'pane_open_failed' });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/panes/focus') {
        if (typeof this.focusPane !== 'function') {
          return json(res, 503, { ok: false, error: 'pane_management_unavailable' });
        }
        const body = await readJson(req);
        const result = await this.focusPane({ ...(body ?? {}), fromAgent: true });
        const status = result?.ok
          ? 200
          : result?.error === 'pane_not_found'
            ? 404
            : 400;
        return json(res, status, result ?? { ok: false, error: 'pane_focus_failed' });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/panes/close') {
        if (typeof this.closePane !== 'function') {
          return json(res, 503, { ok: false, error: 'pane_management_unavailable' });
        }
        const body = await readJson(req);
        const targetId = body?.pane ?? body?.paneId ?? '';
        const result = await this.closePane(targetId);
        const status = result?.ok
          ? 200
          : result?.error === 'pane_not_found'
            ? 404
            : result?.error === 'core_pane_cannot_be_closed'
              ? 409
              : 400;
        return json(res, status, result ?? { ok: false, error: 'pane_close_failed' });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/agent-sessions') {
        if (typeof this.listAgentSessions !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_sessions_unavailable' });
        }
        const sessions = await this.listAgentSessions();
        return json(res, 200, { ok: true, sessions });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/agent-session/open') {
        if (typeof this.openAgentSession !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_session_broker_unavailable' });
        }
        const body = await readJson(req);
        const agent = typeof body.agent === 'string' ? body.agent.trim() : '';
        const mission = typeof body.mission === 'string' ? body.mission.trim() : '';
        const objective = typeof body.objective === 'string' ? body.objective.trim() : '';
        if (!agent || agent.length > 80) {
          return json(res, 400, { ok: false, error: 'valid_agent_required' });
        }
        if (mission.length > 160 || objective.length > 1600) {
          return json(res, 400, { ok: false, error: 'agent_session_input_too_large' });
        }
        const result = await this.openAgentSession({
          agent,
          mission: mission || null,
          objective: objective || null,
        });
        return json(res, result?.ok ? 201 : 422, result ?? { ok: false, error: 'agent_session_open_failed' });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/agents') {
        if (typeof this.getAgentIdentities !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_identity_runtime_unavailable' });
        }
        const agents = await this.getAgentIdentities();
        return json(res, 200, { ok: true, agents });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/agents/bootstrap') {
        if (typeof this.bootstrapAgentIdentities !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_identity_runtime_unavailable' });
        }
        const body = await readJson(req);
        const result = await this.bootstrapAgentIdentities(body ?? {});
        const recoveryBlocked = Array.isArray(result?.agents)
          && result.agents.some(item => item?.error === 'pane_recovery_required');
        return json(
          res,
          result?.ok ? 200 : recoveryBlocked ? 409 : 422,
          result ?? { ok: false, error: 'agent_bootstrap_failed' },
        );
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/mission-envelope') {
        if (typeof this.dispatchAgentMission !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_identity_runtime_unavailable' });
        }
        const body = await readJson(req);
        const result = await this.dispatchAgentMission(body ?? {});
        const status = result?.ok
          ? 200
          : result?.error === 'agent_runtime_initializing'
            ? 503
            : 422;
        return json(res, status, result ?? { ok: false, error: 'mission_dispatch_failed' });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/agent-receipts') {
        if (typeof this.listAgentReceipts !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_identity_runtime_unavailable' });
        }
        const receipts = await this.listAgentReceipts();
        return json(res, 200, { ok: true, receipts });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/missions') {
        if (typeof this.listAgentMissions !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_lifecycle_runtime_unavailable' });
        }
        const missions = await this.listAgentMissions();
        return json(res, 200, { ok: true, missions });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/mission-status') {
        if (typeof this.getAgentMission !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_lifecycle_runtime_unavailable' });
        }
        const envelopeId = String(requestUrl.searchParams.get('envelopeId') || '').trim();
        if (!envelopeId) {
          return json(res, 400, { ok: false, error: 'envelope_id_required' });
        }
        const mission = await this.getAgentMission(envelopeId);
        if (!mission) return json(res, 404, { ok: false, error: 'mission_not_found' });
        return json(res, 200, { ok: true, mission });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/mission-result') {
        if (typeof this.getAgentMission !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_lifecycle_runtime_unavailable' });
        }
        const envelopeId = String(requestUrl.searchParams.get('envelopeId') || '').trim();
        if (!envelopeId) {
          return json(res, 400, { ok: false, error: 'envelope_id_required' });
        }
        const mission = await this.getAgentMission(envelopeId);
        if (!mission) return json(res, 404, { ok: false, error: 'mission_not_found' });
        if (!mission.result) {
          return json(res, 409, {
            ok: false,
            error: 'mission_result_not_captured',
            state: mission.state,
            envelopeId,
          });
        }
        return json(res, 200, {
          ok: true,
          envelopeId,
          state: mission.state,
          result: mission.result,
        });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/parent-mission-status') {
        if (typeof this.getParentAgentMissionStatus !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_lifecycle_runtime_unavailable' });
        }
        const missionId = String(requestUrl.searchParams.get('missionId') || '').trim();
        if (!missionId) {
          return json(res, 400, { ok: false, error: 'mission_id_required' });
        }
        const status = await this.getParentAgentMissionStatus(missionId);
        return json(res, 200, { ok: true, status });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/recovery-checkpoint') {
        if (typeof this.getAgentRecoveryCheckpoint !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_lifecycle_runtime_unavailable' });
        }
        const rawPane = requestUrl.searchParams.get('pane');
        const pane = rawPane == null || rawPane === '' ? null : normalizePaneTarget(rawPane);
        if (rawPane && (!pane || !['chat', 'workspace'].includes(pane))) {
          return json(res, 400, { ok: false, error: 'valid_core_agent_pane_required' });
        }
        const checkpoint = await this.getAgentRecoveryCheckpoint({ pane });
        return json(res, checkpoint?.ok === false ? 422 : 200, checkpoint);
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/mission-reconcile') {
        if (typeof this.reconcileAgentMission !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_lifecycle_runtime_unavailable' });
        }
        const body = await readJson(req);
        const result = await this.reconcileAgentMission(body ?? {});
        const status = result?.ok
          ? 200
          : result?.error === 'mission_not_found'
            ? 404
            : result?.error === 'mission_not_reconciliation_blocked'
              ? 409
              : 422;
        return json(res, status, result ?? { ok: false, error: 'mission_reconcile_failed' });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/mission-cancel') {
        if (typeof this.cancelAgentMission !== 'function') {
          return json(res, 503, { ok: false, error: 'agent_lifecycle_runtime_unavailable' });
        }
        const body = await readJson(req);
        const result = await this.cancelAgentMission(body ?? {});
        const status = result?.ok
          ? 200
          : result?.error === 'mission_not_found'
            ? 404
            : result?.error === 'mission_already_completed'
              ? 409
              : 422;
        return json(res, status, result ?? { ok: false, error: 'mission_cancel_failed' });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/message') {
        const body = await readJson(req);
        const resolved = this.#paneWebContents(body?.pane);
        const pane = resolved.pane;
        const message = messageInput(body);
        if (!pane) return json(res, 400, { ok: false, error: 'valid_message_target_required' });
        if (!resolved.wc) return json(res, 503, { ok: false, error: 'message_target_unavailable', pane });
        if (!message) return json(res, 400, { ok: false, error: 'valid_message_required' });
        if (['chat', 'workspace'].includes(pane) && typeof this.getAgentRecoveryCheckpoint === 'function') {
          const checkpoint = await this.getAgentRecoveryCheckpoint({ pane });
          if (checkpoint?.recoveryRequired || checkpoint?.mutationAllowed === false) {
            return json(res, 409, {
              ok: false,
              error: 'recovery_required',
              pane,
              checkpoint,
            });
          }
        }
        const result = await this.#sendMessage(pane, message);
        const status = result.ok ? 200 : result.error === 'rate_limit_hard_block' ? 429 : 422;
        return json(res, status, result);
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/messages/broadcast') {
        const body = await readJson(req);
        const message = messageInput(body);
        const rawTargets = Array.isArray(body?.targets) ? body.targets : ['chat', 'workspace'];
        const targets = [...new Set(rawTargets.map(normalizePaneTarget).filter(Boolean))];
        if (!message) return json(res, 400, { ok: false, error: 'valid_message_required' });
        if (!targets.length || targets.length !== rawTargets.length) {
          return json(res, 400, { ok: false, error: 'valid_message_targets_required' });
        }
        const unresolvedTargets = targets.filter(target => !this.#paneWebContents(target).pane);
        if (unresolvedTargets.length) {
          return json(res, 400, { ok: false, error: 'valid_message_targets_required', invalidTargets: unresolvedTargets });
        }
        const unavailableTargets = targets.filter(target => !this.#paneWebContents(target).wc);
        if (unavailableTargets.length) {
          return json(res, 503, { ok: false, error: 'message_targets_unavailable', unavailableTargets });
        }
        if (typeof this.getAgentRecoveryCheckpoint === 'function') {
          const blockers = [];
          for (const targetPane of targets) {
            if (!['chat', 'workspace'].includes(targetPane)) continue;
            const checkpoint = await this.getAgentRecoveryCheckpoint({ pane: targetPane });
            if (checkpoint?.recoveryRequired || checkpoint?.mutationAllowed === false) {
              blockers.push({ pane: targetPane, checkpoint });
            }
          }
          if (blockers.length) {
            return json(res, 409, {
              ok: false,
              error: 'recovery_required',
              targets,
              blockers,
            });
          }
        }
        const results = await Promise.all(targets.map(target => this.#sendMessage(target, message)));
        const ok = results.every(result => result.ok);
        return json(res, ok ? 200 : 422, { ok, targets, results });
      }

      const body = req.method === 'POST' ? await readJson(req) : null;
      const target = this.#automationTarget(body?.pane ?? requestUrl.searchParams.get('pane'));
      if (!target.ok) {
        return json(res, target.status, {
          ok: false,
          error: target.error,
          ...(target.pane ? { pane: target.pane } : {}),
        });
      }
      const { pane, wc } = target;
      if (req.method === 'POST' && typeof this.onAgentPaneActivity === 'function') {
        try { this.onAgentPaneActivity(pane); } catch {}
      }

      const recoveryGuardedPaneMutationRoutes = new Set([
        '/v1/navigate',
        '/v1/action',
        '/v1/find-click',
        '/v1/click',
        '/v1/type',
        '/v1/pointer',
        '/v1/upload-file',
        '/v1/generation/recover',
        '/v1/message-recovery/acknowledge',
      ]);
      if (req.method === 'POST'
          && recoveryGuardedPaneMutationRoutes.has(requestUrl.pathname)
          && typeof this.getAgentRecoveryCheckpoint === 'function') {
        const checkpoint = await this.getAgentRecoveryCheckpoint({ pane });
        if (checkpoint?.recoveryRequired || checkpoint?.mutationAllowed === false) {
          return json(res, 409, {
            ok: false,
            error: 'recovery_required',
            pane,
            checkpoint,
          });
        }
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/generation-status') {
        const result = await this.getGenerationStatus(pane);
        return json(res, result.ok ? 200 : 503, result);
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/message-recovery/acknowledge') {
        const result = await this.acknowledgeUnconfirmedMessage(pane, {
          confirm: body?.confirm === true,
        });
        return json(res, result.ok ? 200 : 409, result);
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/message-recovery') {
        const result = await this.getMessageRecoveryStatus(pane);
        return json(res, result.ok ? 200 : 503, result);
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/generation/recover') {
        const result = await this.recoverGeneration(pane, {
          confirm: body?.confirm === true,
          fingerprint: body?.fingerprint,
        });
        const status = result.ok ? 200 : result.error === 'generation_recovery_not_verified'
          ? 409 : result.error === 'explicit_recovery_confirmation_required' ? 403 : 422;
        return json(res, status, result);
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/state') {
        return json(res, 200, {
          ok: true,
          state: {
            instanceId: this.instanceId,
            pane,
            paused: this.paused,
            busy: this.busy,
            queueDepth: this.mutationQueue.length,
            url: wc.getURL(),
            title: wc.getTitle(),
            loading: wc.isLoading(),
            canGoBack: wc.navigationHistory.canGoBack(),
            canGoForward: wc.navigationHistory.canGoForward(),
          },
        });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/text') {
        const text = await wc.executeJavaScript(`(() => ({url: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, 120000)}))()`, true);
        return json(res, 200, { ok: true, pane, page: text });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/interactive') {
        const page = await wc.executeJavaScript(pageSelectorScript(), true);
        return json(res, 200, { ok: true, pane, page });
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/atspi') {
        if (process.platform !== 'linux') {
          return json(res, 503, {
            ok: false,
            error: 'atspi_linux_only',
            detail: `AT-SPI accessibility bus is only supported on Linux (current: ${process.platform})`,
          });
        }
        try {
          const { stdout } = await execFileAsync(resolvePythonExecutable(), [
            '-c',
            ORCA_ATSPI_SNAPSHOT_SCRIPT,
            wc.getTitle(),
          ], {
            timeout: 8000,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
          });
          const snapshot = JSON.parse(stdout);
          if (!snapshot.available) {
            return json(res, 503, {
              ok: false,
              error: 'atspi_unavailable',
              detail: String(snapshot.error || 'pyatspi_unavailable').slice(0, 200),
            });
          }
          if (!snapshot.matched) {
            return json(res, 404, {
              ok: false,
              error: snapshot.error || 'atspi_browser_frame_not_found',
              pane,
              page: { url: wc.getURL(), title: wc.getTitle() },
              frameCandidates: snapshot.frameCandidates || [],
            });
          }
          return json(res, 200, {
            ok: true,
            pane,
            source: 'atspi-orca-accessibility-bus',
            page: { url: wc.getURL(), title: wc.getTitle() },
            ...snapshot,
          });
        } catch (error) {
          return json(res, 503, {
            ok: false,
            error: 'atspi_accessibility_unavailable',
            detail: String(error?.message || error).slice(0, 300),
          });
        }
      }

      if (req.method === 'GET' && requestUrl.pathname === '/v1/accessibility') {
        try {
          const payload = await this.#withDebugger(wc, async () => {
            const frameTreeResult = await wc.debugger.sendCommand('Page.getFrameTree');
            const frames = [];
            const collectFrames = (entry) => {
              if (entry?.frame?.id) frames.push({ id: entry.frame.id, url: entry.frame.url || '' });
              for (const child of entry?.childFrames || []) collectFrames(child);
            };
            collectFrames(frameTreeResult?.frameTree);
            if (!frames.length) throw new Error('frame_tree_unavailable');

            const nodes = [];
            const warnings = [];
            let count = 0;
            for (const frame of frames) {
              try {
                const snapshot = await wc.debugger.sendCommand('Accessibility.getFullAXTree', { frameId: frame.id });
                const rawNodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
                count += rawNodes.length;
                const valueOf = (item) => item && typeof item === 'object' && 'value' in item ? item.value : null;
                for (const node of rawNodes) {
                  if (nodes.length >= 3000) break;
                  const normalized = {
                    id: node.nodeId ?? null,
                    parentId: node.parentId ?? null,
                    frameId: frame.id,
                    frameUrl: frame.url,
                    role: valueOf(node.role),
                    name: valueOf(node.name),
                    description: valueOf(node.description),
                    ignored: Boolean(node.ignored),
                    properties: Object.fromEntries((node.properties || []).map((property) => [property.name, valueOf(property.value)])),
                  };
                  if (!normalized.ignored && (normalized.role || normalized.name || normalized.description || Object.keys(normalized.properties).length)) nodes.push(normalized);
                }
              } catch (error) {
                warnings.push({ frameId: frame.id, error: String(error?.message || error).slice(0, 180) });
              }
            }
            return {
              ok: true,
              pane,
              source: 'chromium-accessibility-tree',
              page: { url: wc.getURL(), title: wc.getTitle() },
              frameCount: frames.length,
              frames,
              count,
              truncated: count > 3000,
              warnings,
              nodes,
            };
          });
          return json(res, 200, payload);
        } catch (error) {
          return json(res, 503, { ok: false, error: 'accessibility_tree_unavailable', detail: String(error?.message || error).slice(0, 300) });
        }
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/navigate') {
        if (typeof body.url !== 'string' || !/^https?:\/\//i.test(body.url)) {
          return json(res, 400, { ok: false, error: 'http_or_https_url_required' });
        }
        let target;
        try { target = new URL(body.url); } catch { return json(res, 400, { ok: false, error: 'invalid_url' }); }
        if (target.username || target.password) return json(res, 400, { ok: false, error: 'url_credentials_not_allowed' });
        await wc.loadURL(target.href);
        this.onEvent({ level: 'info', message: 'Bridge concluiu navegação.' });
        return json(res, 200, { ok: true, pane, url: wc.getURL() });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/action') {
        const history = wc.navigationHistory;
        if (body.action === 'back' && history.canGoBack()) history.goBack();
        else if (body.action === 'forward' && history.canGoForward()) history.goForward();
        else if (body.action === 'reload') wc.reload();
        else if (body.action === 'stop') wc.stop();
        else return json(res, 400, { ok: false, error: 'invalid_or_unavailable_action' });
        return json(res, 200, { ok: true, pane });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/find-click') {
        if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 240) {
          return json(res, 400, { ok: false, error: 'text_required' });
        }
        const normalizedText = body.text
          .normalize('NFD')
          .replace(/\p{Diacritic}/gu, '')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        if (!normalizedText) {
          return json(res, 400, { ok: false, error: 'text_required' });
        }
        // Ranked label match (exact > prefix > substring, shortest label
        // wins): a first substring match clicked list items such as
        // "Mais opções" or a conversation title instead of the control.
        const script = `(() => {
          const findClick = ${findClickControl.toString()};
          const found = findClick(document, ${JSON.stringify(normalizedText)});
          if (!found) return {ok:false,error:'not_found'};
          found.element.scrollIntoView({block:'center',inline:'center'});
          found.element.focus?.();
          found.element.click();
          return {ok:true,clicked:true,label:found.label,match:found.match};
        })()`;

        const frames = wc.mainFrame?.framesInSubtree ?? [];
        let framesChecked = 0;
        for (const frame of frames) {
          try {
            framesChecked += 1;
            const result = await frame.executeJavaScript(script, true);
            if (result?.ok) {
              return json(res, 200, {
                ok: true, pane, clicked: true, framesChecked,
                clickedLabel: result.label ?? null,
                match: result.match ?? null,
              });
            }
          } catch {}
        }
        return json(res, 404, { ok: false, pane, error: 'not_found', framesChecked });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/click') {
        if (typeof body.selector !== 'string' || body.selector.length > 2000) {
          return json(res, 400, { ok: false, error: 'selector_required' });
        }
        const result = await wc.executeJavaScript(`(() => {
          const el = document.querySelector(${JSON.stringify(body.selector)});
          if (!el) return {ok:false,error:'not_found'};
          el.scrollIntoView({block:'center',inline:'center'});
          el.focus?.();
          el.click();
          return {ok:true};
        })()`, true);
        return json(res, result.ok ? 200 : 404, { ...result, pane });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/type') {
        if (typeof body.selector !== 'string' || typeof body.text !== 'string') {
          return json(res, 400, { ok: false, error: 'selector_and_text_required' });
        }
        const result = await wc.executeJavaScript(`(() => {
          const el = document.querySelector(${JSON.stringify(body.selector)});
          if (!el) return {ok:false,error:'not_found'};
          el.scrollIntoView({block:'center',inline:'center'});
          el.focus?.();
          const value = ${JSON.stringify(body.text)};
          if (el.isContentEditable) {
            el.textContent = value;
          } else if ('value' in el) {
            const proto = Object.getPrototypeOf(el);
            const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
            if (descriptor?.set) descriptor.set.call(el, value); else el.value = value;
          } else {
            return {ok:false,error:'not_editable'};
          }
          el.dispatchEvent(new InputEvent('input', {bubbles:true,inputType:'insertText',data:value}));
          el.dispatchEvent(new Event('change', {bubbles:true}));
          return {ok:true};
        })()`, true);
        return json(res, result.ok ? 200 : 400, { ...result, pane });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/pointer') {
        if (!Number.isFinite(body.x) || !Number.isFinite(body.y)) {
          return json(res, 400, { ok: false, error: 'x_y_required' });
        }
        const x = Math.max(0, Math.round(body.x));
        const y = Math.max(0, Math.round(body.y));
        wc.sendInputEvent({ type: 'mouseMove', x, y });
        wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
        return json(res, 200, { ok: true, pane });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/upload-file') {
        const selector = typeof body.selector === 'string' && body.selector.trim()
          ? body.selector.trim()
          : 'input[type="file"]';
        const buttonText = typeof body.buttonText === 'string' && body.buttonText.trim()
          ? body.buttonText.trim()
          : 'Upload files';
        if (typeof body.file !== 'string' || !body.file.trim()) {
          return json(res, 400, { ok: false, error: 'file_required' });
        }
        if (!this.uploadDir) {
          return json(res, 503, { ok: false, error: 'upload_disabled' });
        }
        if (!existsSync(this.uploadDir) || !existsSync(body.file)) return json(res, 404, { ok: false, error: 'file_not_found' });
        const root = realpathSync(this.uploadDir);
        const file = realpathSync(body.file);
        if (!(file === root || file.startsWith(root + path.sep))) {
          return json(res, 403, { ok: false, error: 'file_not_allowlisted' });
        }
        if (!existsSync(file) || !statSync(file).isFile()) {
          return json(res, 404, { ok: false, error: 'file_not_found' });
        }

        await this.#withDebugger(wc, async () => {
          try {
            const evaluated = await wc.debugger.sendCommand('Runtime.evaluate', {
              expression: `document.querySelector(${JSON.stringify(selector)})`,
              returnByValue: false,
            });
            const objectId = evaluated?.result?.subtype === 'null'
              ? null
              : evaluated?.result?.objectId;
            if (objectId) {
              await wc.debugger.sendCommand('DOM.setFileInputFiles', {
                objectId,
                files: [file],
              });
            } else {
              await wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
              const backendNodeId = await new Promise((resolve, reject) => {
                let settled = false;
                const finish = (fn, value) => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  wc.debugger.removeListener('message', onMessage);
                  fn(value);
                };
                const onMessage = (_event, method, params) => {
                  if (method === 'Page.fileChooserOpened' && params?.backendNodeId) {
                    finish(resolve, params.backendNodeId);
                  }
                };
                const timer = setTimeout(() => finish(reject, new Error('file_chooser_timeout')), 6000);
                wc.debugger.on('message', onMessage);
                const clickScript = `(() => {
                  const norm = (v) => String(v || '').normalize('NFD').replace(/\\p{Diacritic}/gu, '').replace(/\\s+/g, ' ').trim().toLowerCase();
                  const needle = norm(${JSON.stringify(buttonText)});
                  const el = [...document.querySelectorAll('button,[role="button"]')]
                    .find((node) => norm(node.innerText || node.getAttribute('aria-label') || '').includes(needle));
                  if (!el) return false;
                  el.click();
                  return true;
                })()`;
                wc.executeJavaScript(clickScript, true)
                  .then((clicked) => { if (!clicked) finish(reject, new Error('upload_button_not_found')); })
                  .catch((error) => finish(reject, error));
              });
              await wc.debugger.sendCommand('DOM.setFileInputFiles', {
                backendNodeId,
                files: [file],
              });
            }
          } finally {
            if (wc.debugger.isAttached()) {
              try { await wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }); } catch {}
            }
          }
        });
        this.onEvent({ level: 'ok', message: `Bridge anexou arquivo aprovado: ${path.basename(file)}` });
        return json(res, 200, { ok: true, pane, filename: path.basename(file) });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/v1/capture') {
        if (pane === 'workspace' && typeof this.captureWorkspace === 'function') {
          const result = await this.captureWorkspace();
          return json(res, result?.ok ? 200 : 500, {
            ...(result ?? { ok: false, error: 'capture_failed' }),
            pane,
          });
        }
        mkdirSync(this.captureDir, { recursive: true });
        const image = await wc.capturePage();
        const filename = `${pane}-${Date.now()}.png`;
        const output = path.join(this.captureDir, filename);
        writeFileSync(output, image.toPNG(), { mode: 0o600, flag: 'wx' });
        return json(res, 200, { ok: true, pane, path: output });
      }

      return json(res, 404, { ok: false, error: 'not_found' });
    } catch (error) {
      const code = error.message === 'invalid_json' ? 'invalid_json' : 'internal_error';
      this.onEvent({ level: 'error', message: `Bridge: ${code}` });
      if (!res.destroyed) return json(res, code === 'invalid_json' ? 400 : 500, { ok: false, error: code });
    } finally {
      releaseMutation?.();
    }
  }
}
