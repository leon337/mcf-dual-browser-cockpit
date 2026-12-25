import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { LiveAgentEventBus } from './live-agent-events.mjs';
import { isGenerationStopControl } from './generation-control.mjs';
import { observeUserTurns, observeTurns, observeTurnNodes, verifyUserTurnDelivery, detectAckMarker, findSendControl, findClickControl, sampleGenerationDOM, GenerationStallTracker } from './message-dom.mjs';
import { buildRuntimeDiscovery } from './runtime-discovery.mjs';
import { buildControlCatalog } from './control-catalog.mjs';
import { AUTH_PROBE_SCRIPT, classifyAuthSurface } from './auth-detector.mjs';
import { resolvePythonExecutable } from './paths.mjs';
import {
  ORCA_ATSPI_SNAPSHOT_SCRIPT,
  normalizePaneTarget,
  providerDomPane,
  messageInput,
  json,
  readJson,
  pageSelectorScript,
} from './bridge-http.mjs';
import { detectComposerBlockReason } from './provider-selectors/index.mjs';
import {
  buildComposerReadinessProbe,
  buildDraftCleanupProbe,
  buildInsertVerificationProbe,
  buildSendActionProbe,
  buildPostSendCheckProbe,
  buildWakeBeforeSendProbe,
  buildWakeDomClickProbe,
} from './dom-probes/composer.mjs';
import { wakeBeforeSend as runWakeBeforeSend } from './wake-before-send.mjs';
import {
  buildMissionEnvelope, normalizeAgent, normalizeMissionId, validateSender,
  MISSION_ACK_WINDOW_MS, MISSION_ACK_BRIDGE_TIMEOUT_MS,
} from './mission-sessions.mjs';

const execFileAsync = promisify(execFile);

export class LocalAgentBridge {
  constructor({
    getWorkspaceWebContents,
    getPaneWebContents = null,
    getPaneProvider = null,
    listPanes = null,
    openPane = null,
    closePane = null,
    suspendPane = null,
    focusPane = null,
    prepareBackgroundPane = null,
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
    getBaton = null,
    transferBaton = null,
    listMissionSessions = null,
    openMissionSession = null,
    sweepMissionSessions = null,
    messageComposerReadyTimeoutMs = 30000,
    messageComposerReadyPollMs = 250,
    messageVerifyAttempts = 100,
    messageVerifyPollMs = 150,
    missionAckTimeoutMs = MISSION_ACK_WINDOW_MS,
    missionAckPollMs = 1000,
    // Wake-before-send (#614): objeto sobrescreve WAKE_DEFAULTS;
    // false desliga o passo (kill switch), null usa os defaults.
    wakeBeforeSend = null,
    // Shadow do ledger (E2E triângulo): observador opcional injetado
    // pelo main; null = comportamento atual exato. Nunca bloqueia.
    ledgerShadow = null,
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
    this.suspendPane = typeof suspendPane === 'function' ? suspendPane : null;
    this.focusPane = typeof focusPane === 'function' ? focusPane : null;
    this.prepareBackgroundPane = typeof prepareBackgroundPane === 'function'
      ? prepareBackgroundPane : null;
    this.getStageState = typeof getStageState === 'function' ? getStageState : null;
    this.inspectPaneAuth = typeof inspectPaneAuth === 'function' ? inspectPaneAuth : null;
    this.onAgentPaneActivity = typeof onAgentPaneActivity === 'function' ? onAgentPaneActivity : null;
    this.captureDir = captureDir;
    this.instanceId = instanceId;
    this.agentProfile = agentProfile;
    this.paused = false;
    this.busy = false;
    this.mutationQueue = [];
    this.livePaneOps = 0; // capture-inline em voo (#623)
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
    this.getBaton = typeof getBaton === 'function' ? getBaton : null;
    this.transferBaton = typeof transferBaton === 'function' ? transferBaton : null;
    this.listMissionSessions = typeof listMissionSessions === 'function' ? listMissionSessions : null;
    this.openMissionSession = typeof openMissionSession === 'function' ? openMissionSession : null;
    this.sweepMissionSessions = typeof sweepMissionSessions === 'function' ? sweepMissionSessions : null;
    this.messageComposerReadyTimeoutMs = Number.isFinite(messageComposerReadyTimeoutMs)
      ? Math.max(0, Number(messageComposerReadyTimeoutMs))
      : 30000;
    this.messageComposerReadyPollMs = Number.isFinite(messageComposerReadyPollMs)
      ? Math.max(1, Number(messageComposerReadyPollMs))
      : 250;
    this.messageVerifyAttempts = Number.isFinite(messageVerifyAttempts)
      ? Math.max(1, Math.floor(Number(messageVerifyAttempts)))
      : 100;
    this.messageVerifyPollMs = Number.isFinite(messageVerifyPollMs)
      ? Math.max(1, Number(messageVerifyPollMs))
      : 150;
    this.missionAckTimeoutMs = Number.isFinite(missionAckTimeoutMs)
      ? Math.max(0, Number(missionAckTimeoutMs)) : MISSION_ACK_WINDOW_MS;
    this.missionAckPollMs = Number.isFinite(missionAckPollMs)
      ? Math.max(1, Number(missionAckPollMs)) : 1000;
    this.wakeBeforeSendConfig = wakeBeforeSend === false
      ? false
      : (wakeBeforeSend && typeof wakeBeforeSend === 'object' ? wakeBeforeSend : {});
    this.generationStalls = new GenerationStallTracker();
    this.uncertainMessageSends = new Map();
    // Registro consultavel de ack de missao (#629): ackMarker ->
    // {pane, deliveryConfirmed, accepted, status}. Sobrevive a
    // reconciliacao (que apaga o pendente) para quem chama poder
    // confirmar accepted=true depois, via GET /v1/message-ack.
    this.messageAcks = new Map();
    this.ledgerShadow = ledgerShadow;
    // Ultima atividade confirmada por painel, para o wake-before-send
    // reconhecer painel ja acordado/recem-usado e nao atrasar a toa.
    this.paneLastActivityAt = new Map();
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
      // Ack em 'timeout' segue nao resolvido ate reconciliar (#629):
      // contar so 'pending' escondia ack tardio ainda nao aceito.
      pendingAcks: [...this.messageAcks.values()]
        .filter(entry => entry.status !== 'accepted').length,
      pendingAckPanes: [...new Set([...this.messageAcks.values()]
        .filter(entry => entry.status !== 'accepted')
        .map(entry => entry.pane))],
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
    // Ack de missao pode esperar a janela inteira fora da fila (#629):
    // timeouts de socket/request menores que a janela + envio
    // destruiam a resposta antes de accepted=true chegar a quem
    // chamou. Constantes coerentes em mission-sessions.mjs.
    server.requestTimeout = MISSION_ACK_BRIDGE_TIMEOUT_MS;
    server.headersTimeout = 10000;
    server.setTimeout(MISSION_ACK_BRIDGE_TIMEOUT_MS,
      socket => socket.destroy());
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
  // /v1/baton/transfer e sincrono e local (sem GUI/foco): nao espera a fila.
  static FAST_MUTATION_PATHS = new Set(['/v1/panes/focus', '/v1/capture-inline', '/v1/baton/transfer']); // capture-inline e leitura: nao espera a fila de mutacoes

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

  // Prepara o painel para envio/leitura em segundo plano ANTES de obter o
  // webContents (#614): painel suspenso nao tem webContents e painel fora
  // do palco tem bounds 0/visibility hidden; obter o wc antes da retomada
  // era a causa do 503 message_target_unavailable e do 422
  // pane_page_load_timeout. Nunca traz ao palco nem rouba foco; restore()
  // devolve o estado anterior (bounds do palco) ao fim da operacao.
  async #prepareBackground(pane) {
    if (this.prepareBackgroundPane) {
      try {
        const prepared = await this.prepareBackgroundPane({ pane, background: true });
        return prepared && typeof prepared === 'object' ? prepared : { ok: true };
      } catch (error) {
        return { ok: false, error: 'background_prepare_failed',
          detail: String(error?.message || error) };
      }
    }
    try { await this.focusPane?.({ pane, fromAgent: true, background: true }); } catch {}
    return { ok: true, legacyBackgroundFocus: true };
  }

  async #withBackgroundPane(pane, fn) {
    const prepared = await this.#prepareBackground(pane);
    try {
      const { wc } = this.#paneWebContents(pane);
      return await fn(wc, prepared);
    } finally {
      try { prepared?.restore?.(); } catch {}
    }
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

  async sendMessage(target, message, options = {}) {
    const pane = normalizePaneTarget(target);
    const normalizedMessage = messageInput({ message });
    if (!pane) return { ok: false, error: 'valid_message_target_required' };
    if (!normalizedMessage) return { ok: false, error: 'valid_message_required' };
return this.#sendMessage(pane, normalizedMessage, options);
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

  #recordMessageAck(pane, ackMarker, patch = {}) {
    if (!ackMarker) return null;
    const previous = this.messageAcks.get(ackMarker) ?? {
      pane, ackMarker, domPresent: true, deliveryConfirmed: true,
      accepted: false, status: 'pending',
      createdAt: new Date().toISOString(),
    };
    const entry = { ...previous, ...patch, pane, ackMarker,
      updatedAt: new Date().toISOString() };
    entry.accepted = entry.status === 'accepted';
    try {
      if (entry.accepted) this.ledgerShadow?.observeBridgeAck(entry);
    } catch { /* shadow nunca altera o fluxo atual */ }
    this.messageAcks.delete(ackMarker);
    this.messageAcks.set(ackMarker, entry);
    while (this.messageAcks.size > 200) {
      this.messageAcks.delete(this.messageAcks.keys().next().value);
    }
    return entry;
  }

  // Entrega/ack nao resolvido neste painel? Guardas de suspensao e
  // eviccao do planner consultam isto via main (B3, #629): painel com
  // ack pendente/em timeout nunca suspende nem evicta.
  hasPendingDelivery(pane) {
    if (this.uncertainMessageSends.has(pane)) return true;
    return [...this.messageAcks.values()]
      .some(entry => entry.pane === pane && entry.status !== 'accepted');
  }

  // Sonda direta do marcador no DOM do painel, sem depender de haver
  // pendente em uncertainMessageSends: ack tardio reconcilia mesmo
  // depois de acknowledge do operador ou de o pendente ter sido
  // limpo (#629 — antes o status ficava 'timeout' para sempre).
  async #probeAckMarker(pane, ackMarker) {
    if (!ackMarker) return false;
    const { wc } = this.#paneWebContents(pane);
    return this.#withBackgroundPane(pane, async (preparedWc) => {
      const liveWc = preparedWc && !preparedWc.isDestroyed?.()
        ? preparedWc : wc;
      if (!liveWc || liveWc.isDestroyed?.()
          || typeof liveWc.executeJavaScript !== 'function') return false;
      const found = await liveWc.executeJavaScript(`(() => {
        const detectAckMarker = ${detectAckMarker.toString()};
        const observeTurnNodes = ${observeTurnNodes.toString()};
        const observeTurns = ${observeTurns.toString()};
        const composer = document.querySelector('#prompt-textarea')
          || document.querySelector('textarea')
          || document.querySelector('[contenteditable="true"]');
        return detectAckMarker({
          marker: ${JSON.stringify(ackMarker)},
          assistantTexts: observeTurns(document)
            .filter(turn => turn.role === 'assistant')
            .map(turn => String(turn.text || '')),
          bodyText: String(document.body?.innerText || ''),
          userText: [...document.querySelectorAll(
            '[data-user-message-bubble], .bg-chat-user-bubble, '
            + '[data-message-author-role="user"], user-query-content')]
            .map(node => String(node.innerText || '')).join('\n'),
          composerText: composer
            ? String(composer.innerText || composer.value || '') : '',
        });
      })()`, true).catch(() => false);
      return found === true;
    }).catch(() => false);
  }

  // Status consultavel do ack (#629): por ackMarker ou ultimo do painel.
  // Se nao aceito, re-verifica o DOM na hora (leitura, fora da fila de
  // mutacoes): ack tardio vira accepted=true nesta consulta, mesmo sem
  // pendente registrado.
  async getMessageAckStatus({ ackMarker = null, pane = null } = {}) {
    let entry = ackMarker ? this.messageAcks.get(ackMarker) : null;
    if (!entry && pane) {
      entry = [...this.messageAcks.values()].reverse()
        .find(candidate => candidate.pane === pane) ?? null;
    }
    if (!entry) return { ok: false, error: 'message_ack_not_found' };
    if (entry.status !== 'accepted') {
      const { wc } = this.#paneWebContents(entry.pane);
      await this.#reconcilePendingMessage(entry.pane, wc).catch(() => null);
      entry = this.messageAcks.get(entry.ackMarker) ?? entry;
      if (entry.status !== 'accepted'
          && await this.#probeAckMarker(entry.pane, entry.ackMarker)) {
        if (this.uncertainMessageSends.get(entry.pane)?.ackMarker
            === entry.ackMarker) {
          this.uncertainMessageSends.delete(entry.pane);
        }
        entry = this.#recordMessageAck(entry.pane, entry.ackMarker, {
          status: 'accepted', acceptanceEvidence: 'ack_marker_late',
          domPresent: true, deliveryConfirmed: true,
        }) ?? entry;
      }
    }
    return { ok: true, ...entry,
      ackStatusUrl: `/v1/message-ack?ackMarker=${encodeURIComponent(entry.ackMarker)}` };
  }

  async #reconcilePendingMessage(pane, wc) {
    const pending = this.uncertainMessageSends.get(pane);
    if (!pending) return { pending: false };
    // Reconcilia com o painel preparado em background: sem bounds reais o
    // innerText da bolha vem vazio e o pendente nunca confirma (#614).
    return this.#withBackgroundPane(pane, async (preparedWc) => {
      const liveWc = preparedWc && !preparedWc.isDestroyed?.() ? preparedWc : wc;
      return this.#reconcilePendingMessagePrepared(pane, liveWc);
    });
  }

  async #reconcilePendingMessagePrepared(pane, wc) {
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
      const check = verify({
        pane: domPane, baseline, observation: observe(document, domPane),
        expectedMessage, composerCleared, url: location.href,
      });
      const ackMarker = ${JSON.stringify(pending.ackMarker ?? null)};
      let ackPresent = false;
      if (ackMarker) {
        const observeTurnNodes = ${observeTurnNodes.toString()};
        const observeTurns = ${observeTurns.toString()};
        const detectAckMarker = ${detectAckMarker.toString()};
        ackPresent = detectAckMarker({
          marker: ackMarker,
          assistantTexts: observeTurns(document)
            .filter(turn => turn.role === 'assistant')
            .map(turn => String(turn.text || '')),
          bodyText: String(document.body?.innerText || ''),
          userText: [...document.querySelectorAll(
            '[data-user-message-bubble], .bg-chat-user-bubble, '
            + '[data-message-author-role="user"], user-query-content')]
            .map(node => String(node.innerText || ''))
            .join(String.fromCharCode(10)),
          composerText: composer
            ? String(composer.innerText || composer.value || '') : '',
        });
      }
      return { ...check, ackPresent };
    })()`, true).catch(() => null);
    const states = {
      domPresent: probe?.domPresent === true,
      deliveryConfirmed: probe?.deliveryConfirmed === true,
      sendingStatus: probe?.sendingStatus === true,
      accepted: probe?.ackPresent === true,
      ackMarker: pending.ackMarker ?? null,
    };
    // Ack presente aceita por si so (#629): o marcador e unico e so o
    // destinatario o produz; exigir deliveryConfirmed recalculado
    // contra o baseline antigo travava ack tardio em 'timeout' mesmo
    // com o marcador visivel no DOM.
    if (probe?.ackPresent
        || (probe?.deliveryConfirmed && !pending.ackMarker)) {
      this.uncertainMessageSends.delete(pane);
      if (pending.ackMarker) {
        this.#recordMessageAck(pane, pending.ackMarker, {
          status: 'accepted', acceptanceEvidence: 'ack_marker',
          domPresent: true, deliveryConfirmed: true,
        });
      }
      return { pending: false, confirmed: true, recovered: true,
        ...states, domPresent: true, deliveryConfirmed: true,
        accepted: pending.ackMarker ? true : states.accepted };
    }
    return { pending: true, confirmed: false, ...states };
  }

  // Reconcilia sozinho em segundo plano: painel nao fica travado
  // esperando humano quando a mensagem chegou atrasada no DOM.
  #scheduleAutoReconcile(pane, wc, tries = 0) {
    // 60 x 10s = 10 min: ack tardio alem da janela de envio continua
    // reconciliando sozinho; a consulta de status re-verifica tambem.
    if (tries >= 60 || !this.uncertainMessageSends.has(pane)) return;
    const timer = setTimeout(async () => {
      try {
        const state = await this.#reconcilePendingMessage(pane, wc);
        if (state.pending) this.#scheduleAutoReconcile(pane, wc, tries + 1);
        else this.onEvent({ level: 'ok', message: 'Bridge reconciliou envio pendente de ' + pane + '.' });
      } catch { this.#scheduleAutoReconcile(pane, wc, tries + 1); }
    }, 10000);
    timer.unref?.();
  }

  async getMessageRecoveryStatus(target) {
    const { pane, wc } = this.#paneWebContents(target);
    if (!pane) return { ok: false, error: 'message_target_unavailable' };
    const state = await this.#reconcilePendingMessage(pane, wc);
    const ack = state.ackMarker
      ? this.messageAcks.get(state.ackMarker) : null;
    return {
      ok: true, pane, ...state,
      ...(ack ? { ackStatus: ack.status,
        accepted: ack.accepted === true || state.accepted === true,
        ackStatusUrl: `/v1/message-ack?ackMarker=${encodeURIComponent(ack.ackMarker)}` } : {}),
      retrySafe: !state.pending && !state.confirmed,
      recoveryRequired: Boolean(state.pending),
    };
  }

  async acknowledgeUnconfirmedMessage(target, { confirm = false } = {}) {
    const { pane, wc } = this.#paneWebContents(target);
    if (!pane) return { ok: false, error: 'message_target_unavailable' };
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

    return wc.executeJavaScript(buildComposerReadinessProbe(), true).catch(error => ({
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


  // Apos alternar de painel, a pagina pode ainda estar carregando/renderizando.
  // Enviar nesse estado deixa a mensagem pendente e bloqueia por reconciliacao:
  // espera load completo + readyState complete, estavel por 2 polls.
  // visibilityState hidden NAO bloqueia (#614 rodada 2): painel fora do
  // palco preparado em background tem bounds reais dentro da janela mas
  // atras dos paineis visiveis, e o Chromium o marca hidden por oclusao;
  // quem decide se da para enviar e a prontidao do composer (rect real),
  // checada logo depois. Bloquear por hidden era o 422 da matriz.
  async #waitForPanePageLoaded(wc, timeoutMs = 15000) {
    if (typeof wc?.isLoading !== 'function') return { ok: true };
    const deadline = Date.now() + timeoutMs;
    let stablePolls = 0;
    while (Date.now() < deadline) {
      if (!wc || wc.isDestroyed?.()) return { ok: false, error: 'message_target_unavailable' };
      let state = null;
      try {
        state = await wc.executeJavaScript(
          "(() => ({ readyState: document.readyState, visibility: document.visibilityState }))()",
          true,
        );
      } catch { state = null; }
      const loaded = wc.isLoading?.() !== true
        && (!state?.readyState || state.readyState === 'complete');
      stablePolls = loaded ? stablePolls + 1 : 0;
      if (stablePolls >= 2) return { ok: true, visibility: state?.visibility ?? null };
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return { ok: false, error: 'pane_page_load_timeout',
      loading: wc.isLoading?.() === true };
  }

  async #cleanupComposerDraft(wc) {
    if (!wc || wc.isDestroyed?.() || typeof wc.executeJavaScript !== 'function') {
      return { ok: false, cleaned: false, error: 'draft_cleanup_target_unavailable' };
    }

    const result = await wc.executeJavaScript(buildDraftCleanupProbe(), true).catch(error => ({
      ok: false,
      cleaned: false,
      error: String(error?.message || error),
    }));

    return result ?? { ok: false, cleaned: false, error: 'draft_cleanup_failed' };
  }

  // Wake-before-send (#614): acorda chat ocioso ("dormindo") com clique
  // sintetico de foco no composer via webContents.sendInputEvent e
  // espera de prontidao com teto ~3s, ANTES de preencher/enviar. O input
  // vai direto ao webContents do painel preparado em background (bounds
  // reais atras do palco): nao traz o painel ao palco, nao e hit-test na
  // janela e nao rouba o foco do SO/GUI do Leandro. Estrategia completa
  // em wake-before-send.mjs. Vale para todo o caminho oficial, pois CLI
  // (tools/mcf-msg.mjs), conector Gemini->Multichat (POST /v1/message) e
  // agent-runtime convergem para #sendMessagePrepared.
  async #wakeBeforeSend(pane, wc) {
    if (this.wakeBeforeSendConfig === false) {
      return { ok: true, skipped: true, degraded: false, reason: 'wake_disabled' };
    }
    const wake = await runWakeBeforeSend({
      config: this.wakeBeforeSendConfig,
      lastActivityAt: this.paneLastActivityAt.get(pane) ?? null,
      probe: mode => wc.executeJavaScript(buildWakeBeforeSendProbe(mode), true),
      click: async (probeState) => {
        // #50: painel "Inativo" (document.hasFocus()===false) nao acorda
        // com clique sintetico sozinho: foco do webContents antes do
        // clique, sem trazer ao palco e sem mainWindow.focus().
        let documentFocusAttempted = false;
        if (probeState?.documentHasFocus === false
          && typeof wc.focus === 'function') {
          wc.focus();
          documentFocusAttempted = true;
        }
        const rect = probeState?.composerRect;
        const viewport = probeState?.viewport;
        if (typeof wc.sendInputEvent === 'function'
          && Number.isFinite(rect?.centerX) && Number.isFinite(rect?.centerY)) {
          const clamp = (value, max) => Math.max(0,
            Math.min(Math.round(value), Number.isFinite(max) && max > 0 ? max - 1 : Math.round(value)));
          const x = clamp(rect.centerX, viewport?.width);
          const y = clamp(rect.centerY, viewport?.height);
          wc.sendInputEvent({ type: 'mouseMove', x, y });
          wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
          wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
          return { method: 'sendInputEvent', documentFocusAttempted };
        }
        const dom = await wc.executeJavaScript(buildWakeDomClickProbe(), true)
          .catch(() => null);
        return { method: dom?.ok ? 'dom' : 'none', documentFocusAttempted };
      },
    });
    if (wake?.ok) this.paneLastActivityAt.set(pane, Date.now());
    return wake;
  }

  async #sendMessage(target, message, options = {}) {
    const { pane } = this.#paneWebContents(target);
    if (!pane) return { ok: false, error: 'invalid_message_target' };
    const result = await this.#sendMessageObserved(pane, message, options);
    // Shadow observa TODOS os caminhos convergentes (rota /v1/message,
    // broadcast, agent-runtime), sem bloquear nem alterar o resultado.
    try {
      this.ledgerShadow?.observeSend({ pane, message, result });
    } catch { /* shadow nunca altera o fluxo atual */ }
    return result;
  }

  async #sendMessageObserved(pane, message, options = {}) {
    // Retoma suspenso e da bounds reais fora do palco ANTES de obter o
    // webContents (#614 bugs 1-2), sem palco/foco; restore ao fim.
    return this.#withBackgroundPane(pane, (wc, prepared) => {
      if (!wc) return { ok: false, pane, error: 'message_target_unavailable',
        backgroundPrepared: prepared ?? null };
      return this.#sendMessagePrepared(pane, message, wc, prepared, options);
    });
  }

  async #sendMessagePrepared(pane, message, wc, backgroundPrepared = null, options = {}) {
    const requireAck = options?.requireAck === true;
    const ackMarker = typeof options?.ackMarker === 'string' && options.ackMarker
      ? options.ackMarker : null;
    if (typeof wc.executeJavaScript !== 'function' || typeof wc.insertText !== 'function') {
      return { ok: false, pane, error: 'message_transport_unavailable' };
    }

    const unresolved = this.uncertainMessageSends.get(pane);
    if (unresolved) {
      const recovery = await this.#reconcilePendingMessage(pane, wc);
      if (recovery.confirmed && unresolved.message === message) {
        return { ok: true, pane, domPresent: true, deliveryConfirmed: true,
          accepted: recovery.accepted === true, recovered: true,
          resent: false, url: wc.getURL?.() || null };
      }
      if (recovery.pending) {
        return { ok: false, pane, error: 'message_delivery_reconciliation_required',
          retrySafe: false, recoveryRequired: true, resent: false };
      }
    }

    // Painel ja preparado em segundo plano por #withBackgroundPane
    // (retomado se suspenso, bounds reais fora do palco, sem foco).
    const pageLoaded = await this.#waitForPanePageLoaded(wc);
    if (!pageLoaded?.ok) {
      return { ok: false, pane, error: pageLoaded?.error ?? 'pane_page_load_timeout',
        backgroundPrepared: backgroundPrepared ?? null, pageLoaded: pageLoaded ?? null };
    }
    await new Promise(resolve => setTimeout(resolve, 400));

    const readiness = await this.#waitForMessageComposerReady(wc);
    if (!readiness?.ok) {
      return {
        ok: false,
        pane,
        error: readiness?.error ?? 'chat_composer_not_ready',
        readiness: readiness?.readiness ?? null,
      };
    }

    // Acordar antes de preencher (#614): chat ocioso preenchido e
    // enviado direto fica "sempre enviando". Timeout duro aborta aqui,
    // antes de digitar, com erro recuperavel e sem risco de duplicar.
    const wake = await this.#wakeBeforeSend(pane, wc);
    if (!wake?.ok) {
      return {
        ok: false,
        pane,
        error: wake?.error ?? 'chat_wake_timeout',
        retrySafe: true,
        recoveryRequired: false,
        resent: false,
        wake: wake ?? null,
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

      const detectBlockReason = ${detectComposerBlockReason.toString()};
      const blockReason = detectBlockReason(composer);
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

    const typed = await wc.executeJavaScript(buildInsertVerificationProbe(message), true).catch(error => ({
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

    const sent = await wc.executeJavaScript(buildSendActionProbe({ blockOnActiveGeneration: true }), true);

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
    const verifyStartedAt = Date.now();
    // #629: ao confirmar entrega, registra ack pendente (bloqueia
    // reenvio no mesmo painel), agenda reconciliador assincrono e
    // libera a fila global de mutacoes; a espera do ack continua
    // fora da fila, sem travar envios para outros paineis.
    let deliveryNotified = false;
    const notifyDeliveryConfirmed = (current) => {
      if (deliveryNotified || !requireAck || !ackMarker) return;
      deliveryNotified = true;
      this.#recordMessageAck(pane, ackMarker, {
        status: current?.ackPresent ? 'accepted' : 'pending',
        ...(current?.ackPresent ? { acceptanceEvidence: 'ack_marker' } : {}),
      });
      if (!current?.ackPresent) {
        this.uncertainMessageSends.set(pane, {
          message, baseline: prepared.baseline,
          observedAt: Date.now(), ackMarker,
        });
        this.#scheduleAutoReconcile(pane, wc);
      }
      try { options?.onDeliveryConfirmed?.({ pane, ackMarker }); } catch {}
    };
    // Web panes (Muse) navigate/render the new turn slower than the old
    // 20x150ms window; success breaks out early, so wait as long as Gemini.
    // Janela padrao 100x150ms = 15s: alem disso e "sempre enviando" e o
    // resultado traz diagnostico do estado real, sem reenviar (#614).
    for (let attempt = 0; ; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, this.messageVerifyPollMs));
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
        const { sent, domPresent, deliveryConfirmed, sendingStatus,
          failedStatus, conversationAdvanced, messageMatchesLastUserTurn,
          conversationBindingPreserved } = check;
        const isStopControl = ${isGenerationStopControl.toString()};
        const generationActive = [...document.querySelectorAll('button')]
          .some(button => isStopControl({
            ariaLabel: button.getAttribute('aria-label'),
            testId: button.getAttribute('data-testid'),
            title: button.title,
            text: button.innerText,
          }));
        const assistantAdvanced = Boolean(lastAssistantMessageId)
          && lastAssistantMessageId !== baselineLastAssistantMessageId;
        const ackMarker = ${JSON.stringify(ackMarker)};
        let ackPresent = false;
        if (ackMarker) {
          // Contagem de ocorrencias (#629): o envelope na bolha do
          // usuario contem o marcador, entao presenca no body nao
          // basta nem pode exigir ausencia na bolha do usuario.
          const detectAckMarker = ${detectAckMarker.toString()};
          ackPresent = detectAckMarker({
            marker: ackMarker,
            assistantTexts: assistantMessages
              .map(turn => String(turn.text || '')),
            bodyText: String(document.body?.innerText || ''),
            userText: [...document.querySelectorAll(
              '[data-user-message-bubble], .bg-chat-user-bubble, '
              + '[data-message-author-role="user"], user-query-content')]
              .map(node => String(node.innerText || ''))
              .join(String.fromCharCode(10)),
            composerText: text,
          });
        }
        const accepted = ackPresent || generationActive || assistantAdvanced;
        return {
          ok: true,
          composerCleared,
          conversationAdvanced,
          messageMatchesLastUserTurn,
          conversationBindingPreserved,
          domPresent,
          deliveryConfirmed,
          sendingStatus,
          failedStatus,
          generationActive,
          assistantAdvanced,
          ackPresent,
          accepted,
          acceptanceEvidence: ackPresent ? 'ack_marker'
            : generationActive ? 'generation_active'
            : assistantAdvanced ? 'assistant_turn' : null,
          sent,
          url,
          userMessageCount: observation.userMessageCount,
          lastUserMessageId: observation.lastUserMessageId,
          lastAssistantMessageId,
          baselineLastAssistantMessageId,
        };
      })()`, true).catch(() => null);
      // P0 #629: bolha "Ainda enviando" nunca encerra como sucesso;
      // P0 #629: bolha em envio nunca encerra como sucesso;
      // relay de missao so encerra com ack aceito. Entrega confirmada
      // libera a fila (notifyDeliveryConfirmed); a janela de ack
      // continua fora dela ate missionAckTimeoutMs.
      if (verification?.deliveryConfirmed) {
        notifyDeliveryConfirmed(verification);
        if (!requireAck || verification?.ackPresent) break;
        if (Date.now() - verifyStartedAt >= this.missionAckTimeoutMs) break;
        await new Promise(resolve => setTimeout(resolve, this.missionAckPollMs));
        continue;
      }
      if (attempt >= this.messageVerifyAttempts - 1) break;
    }

    if (verification?.deliveryConfirmed && requireAck && !verification?.ackPresent) {
      // Pendente ja registrado em notifyDeliveryConfirmed; ack tardio
      // e capturado pelo reconciliador e fica consultavel no registro.
      this.#recordMessageAck(pane, ackMarker, { status: 'timeout' });
      return {
        ok: false, pane, error: 'mission_ack_not_received',
        retrySafe: false, recoveryRequired: true, resent: false,
        domPresent: true, deliveryConfirmed: true, accepted: false,
        sendingStatus: false, ackMarker, wake,
        ackWindowMs: this.missionAckTimeoutMs,
        ackStatusUrl: `/v1/message-ack?ackMarker=${encodeURIComponent(ackMarker)}`,
        diagnosis: {
          stuckSending: false, messagePresentInPane: true,
          pendingReconciliation: true, autoReconcileScheduled: true,
          nextStep: 'do_not_resend; poll ackStatusUrl (GET /v1/message-ack) '
            + 'until accepted=true; late ack reconciles there',
        },
        verification,
      };
    }

    if (!verification?.deliveryConfirmed
        || verification?.messageMatchesLastUserTurn !== true) {
      // A click may have reached Gemini even if its Angular view updated too
      // late to confirm. Never blindly resend a possibly delivered message.
      this.uncertainMessageSends.set(pane, {
        message, baseline: prepared.baseline, observedAt: Date.now(), ackMarker,
      });
      this.#scheduleAutoReconcile(pane, wc);
      const cleanup = await this.#cleanupComposerDraft(wc);
      return {
        ok: false,
        pane,
        error: 'message_send_unconfirmed',
        domPresent: verification?.domPresent === true,
        deliveryConfirmed: false,
        accepted: false,
        sendingStatus: verification?.sendingStatus === true,
        retrySafe: false,
        recoveryRequired: true,
        resent: false,
        method: sent.method ?? null,
        wake,
        // Diagnostico do estado real antes de qualquer acao (#614):
        // mensagem presente no painel mas presa em "enviando" e
        // diferente de mensagem ausente; nos dois casos nunca duplicar,
        // reconciliar/inspecionar o painel primeiro.
        diagnosis: {
          stuckSending: verification?.sendingStatus === true,
          messagePresentInPane: verification?.messageMatchesLastUserTurn === true,
          composerCleared: verification?.composerCleared === true,
          conversationAdvanced: verification?.conversationAdvanced === true,
          pendingReconciliation: true,
          autoReconcileScheduled: true,
          verifyWindowMs: this.messageVerifyAttempts * this.messageVerifyPollMs,
          nextStep: 'do_not_resend; check message-recovery and inspect pane',
        },
        verification,
        cleanup,
      };
    }

    await new Promise(resolve => setTimeout(resolve, 500));
    const postSend = await wc.executeJavaScript(buildPostSendCheckProbe(message), true).catch(error => ({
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

    if (requireAck && ackMarker) {
      if (this.uncertainMessageSends.get(pane)?.ackMarker === ackMarker) {
        this.uncertainMessageSends.delete(pane);
      }
      this.#recordMessageAck(pane, ackMarker, {
        status: 'accepted',
        acceptanceEvidence: verification.acceptanceEvidence ?? 'ack_marker',
      });
    }
    this.paneLastActivityAt.set(pane, Date.now());
    this.onEvent({ level: 'ok', message: 'Bridge enviou mensagem confirmada para ' + pane + '.' });
    return {
      ok: true,
      pane,
      method: sent.method ?? null,
      domPresent: true,
      deliveryConfirmed: true,
      accepted: verification.accepted === true,
      acceptanceEvidence: verification.acceptanceEvidence ?? null,
      sendingStatus: false,
      ackMarker,
      ...(ackMarker ? { ackStatusUrl: `/v1/message-ack?ackMarker=${encodeURIComponent(ackMarker)}` } : {}),
      wake,
      backgroundPrepared: backgroundPrepared ? {
        wasSuspended: backgroundPrepared.wasSuspended === true,
        wasHidden: backgroundPrepared.wasHidden === true,
      } : null,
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

      // Shadow do ledger: status/ack semântico, somente observação.
      if (req.method === 'GET' && requestUrl.pathname === '/v1/ledger-shadow/status') {
        if (!this.ledgerShadow) return json(res, 200, { ok: true, shadow: false });
        return json(res, 200, { ok: true, ...this.ledgerShadow.status() });
      }
      if (req.method === 'POST' && requestUrl.pathname === '/v1/ledger-shadow/ack') {
        if (!this.ledgerShadow) return json(res, 200, { ok: true, shadow: false });
        const body = await readJson(req);
        const result = this.ledgerShadow.observeAck({
          id: body?.id,
          performative: body?.performative || 'accepted',
          ackHash: body?.ackHash,
        });
        return json(res, 200, { ok: !result.error, ...result });
      }

      // Ack de missao consultavel (#629): leitura fora da fila; quem
      // chamou confirma accepted=true mesmo se a espera original caiu.
      if (req.method === 'GET' && requestUrl.pathname === '/v1/message-ack') {
        const result = await this.getMessageAckStatus({
          ackMarker: requestUrl.searchParams.get('ackMarker'),
          pane: requestUrl.searchParams.get('pane'),
        });
        return json(res, result.ok ? 200 : 404, result);
      }

      // Sessoes paralelas por par (missao, agente) (#629): registro
      // consultavel missao -> paineis/threads, antes de qualquer abertura.
      if (req.method === 'GET' && requestUrl.pathname === '/v1/mission-sessions') {
        if (typeof this.listMissionSessions !== 'function') {
          return json(res, 503, { ok: false, error: 'mission_sessions_unavailable' });
        }
        const mission = requestUrl.searchParams.get('mission');
        const agent = requestUrl.searchParams.get('agent');
        if (mission && !normalizeMissionId(mission)) {
          return json(res, 400, { ok: false, error: 'invalid_mission_id' });
        }
        if (agent && !normalizeAgent(agent)) {
          return json(res, 400, { ok: false, error: 'invalid_agent' });
        }
        const sessions = this.listMissionSessions({
          missionId: mission ? normalizeMissionId(mission) : null,
          agent: agent ? normalizeAgent(agent) : null,
        });
        return json(res, 200, { ok: true, instanceId: this.instanceId, sessions });
      }

      // Bastao visivel (#614): consulta do detentor/revisor/aprovador por
      // missao. Sem parametro: lista todos; ?mission=<id>: um so (ou null).
      if (req.method === 'GET' && requestUrl.pathname === '/v1/baton') {
        if (typeof this.getBaton !== 'function') {
          return json(res, 503, { ok: false, error: 'baton_unavailable' });
        }
        const mission = requestUrl.searchParams.get('mission');
        const result = this.getBaton(mission || null);
        return json(res, 200, { ok: true, instanceId: this.instanceId, ...result });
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

        // Socket sem timeout durante todo o POST (#629): espera de ack
        // fora da fila pode durar a janela inteira; timeout menor
        // destruia a resposta antes de accepted=true. Restaura ao fim.
        const previousSocketTimeout = req.socket?.timeout
          ?? MISSION_ACK_BRIDGE_TIMEOUT_MS;
        if (req.socket && !req.socket.destroyed) {
          req.socket.setTimeout(0);
          const restoreSocketTimeout = () => {
            if (!req.socket.destroyed) {
              req.socket.setTimeout(previousSocketTimeout);
            }
          };
          res.once('finish', restoreSocketTimeout);
          res.once('close', restoreSocketTimeout);
        }
        releaseMutation = await this.#acquireMutation(
          req, res, requestUrl.pathname);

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

      // Transferencia de bastao (#614): recusada (422) se faltar objetivo,
      // estado, artefato, evidencia ou receptor. Nao toca GUI nem foco.
      if (req.method === 'POST' && requestUrl.pathname === '/v1/baton/transfer') {
        if (typeof this.transferBaton !== 'function') {
          return json(res, 503, { ok: false, error: 'baton_unavailable' });
        }
        const body = await readJson(req);
        const result = this.transferBaton(body ?? {});
        const status = result?.ok ? 200
          : result?.error === 'baton_transfer_incomplete' ? 422 : 400;
        return json(res, status, result ?? { ok: false, error: 'baton_transfer_failed' });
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

      // Suspender painel (missao MCF #623): o modo painel ao vivo no
      // celular acorda o painel ao abrir e pede suspensao ao sair, se ele
      // ja estava suspenso. As guardas de seguranca (geracao, loading,
      // reconciliacao) vivem no suspendPane do main.
      if (req.method === 'POST' && requestUrl.pathname === '/v1/panes/suspend') {
        if (typeof this.suspendPane !== 'function') {
          return json(res, 503, { ok: false, error: 'pane_management_unavailable' });
        }
        const body = await readJson(req);
        // Espera captura ao vivo em voo terminar (fast-path) para nao
        // destruir o webContents no meio dela.
        for (let i = 0; i < 40 && this.livePaneOps > 0; i++) {
          await new Promise(r => setTimeout(r, 50));
        }
        const result = await this.suspendPane(body?.pane ?? body?.paneId ?? '');
        const status = result?.ok ? 200
          : result?.error === 'pane_not_found' ? 404 : 409;
        return json(res, status, result ?? { ok: false, error: 'pane_suspend_failed' });
      }

      // Abertura idempotente da thread do par (missao, agente) (#629):
      // reusar/acordar suspenso, reabrir pela URL registrada ou criar
      // muse.ai/thread/new rotulada; nunca duplicar o par. Background,
      // sem palco nem foco.
      if (req.method === 'POST' && requestUrl.pathname === '/v1/mission-sessions/open') {
        if (typeof this.openMissionSession !== 'function') {
          return json(res, 503, { ok: false, error: 'mission_sessions_unavailable' });
        }
        const body = await readJson(req);
        const result = await this.openMissionSession(body ?? {});
        const status = result?.ok ? 200
          : ['ambiguous_mission_pane', 'active_pane_ceiling',
            'agent_mission_pane_busy', 'pane_limit_reached'].includes(result?.error)
            ? 409 : 400;
        return json(res, status, result ?? { ok: false, error: 'mission_session_open_failed' });
      }

      // Sweep idle/LRU (#629): dryRun lista candidatos; sem dryRun suspende
      // os ociosos alem do limite (guardas vivem no main/suspendPane).
      if (req.method === 'POST' && requestUrl.pathname === '/v1/mission-sessions/sweep') {
        if (typeof this.sweepMissionSessions !== 'function') {
          return json(res, 503, { ok: false, error: 'mission_sessions_unavailable' });
        }
        const body = await readJson(req);
        const result = await this.sweepMissionSessions({ dryRun: body?.dryRun === true });
        return json(res, result?.ok ? 200 : 409,
          result ?? { ok: false, error: 'mission_session_sweep_failed' });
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
        // Modo missao (#629 fase 3): {missionId, agent} abre/reusa a
        // thread do par e o envelope carrega missao + thread de origem.
        let missionInfo = null;
        let missionMessage = null;
        let missionAckMarker = null;
        const senderCheck = validateSender(body?.from ?? null);
        if (!senderCheck.ok) {
          return json(res, 400, { ok: false, error: 'invalid_sender',
            message: '--from deve ser agente conhecido ou Leandro' });
        }
        if (body?.missionId != null || body?.mission != null) {
          // Validar antes de abrir/suspender qualquer painel (R1 M2).
          if (body?.pane != null) {
            return json(res, 400, { ok: false, error: 'pane_and_mission_conflict' });
          }
          if (!messageInput(body)) {
            return json(res, 400, { ok: false, error: 'valid_message_required' });
          }
          if (typeof this.openMissionSession !== 'function') {
            return json(res, 503, { ok: false, error: 'mission_sessions_unavailable' });
          }
          const opened = await this.openMissionSession({
            missionId: body.missionId ?? body.mission,
            agent: body.agent,
            profileId: body.profileId ?? null,
          });
          if (!opened?.ok) {
            const status = ['ambiguous_mission_pane', 'active_pane_ceiling',
              'agent_mission_pane_busy', 'pane_limit_reached'].includes(opened?.error)
              ? 409 : 400;
            return json(res, status, opened ?? { ok: false, error: 'mission_session_open_failed' });
          }
          missionInfo = opened;
          body.pane = opened.paneId;
          const rawMessage = messageInput(body);
          // P0 #629: relay de missao exige ack com marcador unico.
          missionAckMarker = body.requireAck === false ? null
            : `OK-${opened.missionId}-${String(opened.agent).toUpperCase()}-${randomBytes(4).toString('hex').toUpperCase()}`;
          if (rawMessage) {
            missionMessage = buildMissionEnvelope({
              from: senderCheck.sender ?? body.from ?? null,
              missionId: opened.missionId,
              originThreadUrl: body.originThreadUrl ?? null,
              originPaneId: body.originPaneId ?? body.originPane ?? null,
              message: rawMessage,
              ackMarker: missionAckMarker,
            });
          }
        }
        const resolved = this.#paneWebContents(body?.pane);
        const pane = resolved.pane;
        const message = missionMessage ?? messageInput(body);
        if (!pane) return json(res, 400, { ok: false, error: 'valid_message_target_required' });
        // Painel suspenso/oculto e preparado em background dentro de
        // #sendMessage (#614); nao recusar aqui por wc ainda nulo.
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
        const result = await this.#sendMessage(pane, message, {
          requireAck: Boolean(missionAckMarker), ackMarker: missionAckMarker,
          // Fila global liberada no deliveryConfirmed (#629); a
          // espera do ack segue fora dela e esta resposta ainda
          // entrega accepted=true a quem chamou.
          onDeliveryConfirmed: () => {
            const release = releaseMutation;
            releaseMutation = null;
            release?.();
          },
        });
        const status = result.ok ? 200 : result.error === 'rate_limit_hard_block' ? 429 : 422;
        return json(res, status, missionInfo
          ? { ...result, mission: {
            missionId: missionInfo.missionId, agent: missionInfo.agent,
            paneId: missionInfo.paneId, action: missionInfo.action,
            reused: missionInfo.action === 'reuse',
            wake: missionInfo.wake === true, label: missionInfo.label,
            agentId: missionInfo.agent, threadUrl: missionInfo.threadUrl ?? null,
            ackMarker: missionAckMarker,
          } }
          : result);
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
      // Leitura e recovery funcionam em painel suspenso/oculto: prepara em
      // background (sem palco/foco) em vez de 503 do #automationTarget.
      if (req.method === 'GET' && requestUrl.pathname === '/v1/message-recovery') {
        const result = await this.getMessageRecoveryStatus(
          requestUrl.searchParams.get('pane'));
        return json(res, result.ok ? 200 : 503, result);
      }
      if (req.method === 'POST' && requestUrl.pathname === '/v1/message-recovery/acknowledge') {
        const result = await this.acknowledgeUnconfirmedMessage(body?.pane, {
          confirm: body?.confirm === true,
        });
        return json(res, result.ok ? 200 : 409, result);
      }
      if (req.method === 'GET' && requestUrl.pathname === '/v1/text') {
        const { pane } = this.#paneWebContents(requestUrl.searchParams.get('pane'));
        if (!pane) return json(res, 400, { ok: false, error: 'valid_pane_required' });
        const result = await this.#withBackgroundPane(pane, async (wc, prepared) => {
          if (!wc) return { ok: false, pane, error: 'pane_unavailable',
            backgroundPrepared: prepared ?? null };
          const text = await wc.executeJavaScript(
            `(() => ({url: location.href, title: document.title, visibility: document.visibilityState, text: (document.body?.innerText || '').slice(0, 120000)}))()`, true);
          return { ok: true, pane, page: text };
        });
        return json(res, result.ok ? 200 : 503, result);
      }
      // Painel ao vivo no celular (missao MCF #623): captura e input
      // acordam painel suspenso/oculto em segundo plano (bounds reais,
      // sem palco nem foco) em vez de 503; restore() devolve os bounds.
      if ((req.method === 'POST' && requestUrl.pathname === '/v1/capture-inline')
          || (req.method === 'POST' && requestUrl.pathname === '/v1/inline-input')) {
        const { pane } = this.#paneWebContents(body?.pane);
        if (!pane) return json(res, 400, { ok: false, error: 'valid_pane_required' });
        // Sem onAgentPaneActivity: painel ao vivo e segundo plano,
        // nao promove o painel ao palco do desktop (#623 revisao R1).
        if (requestUrl.pathname === '/v1/inline-input'
            && typeof this.getAgentRecoveryCheckpoint === 'function') {
          const checkpoint = await this.getAgentRecoveryCheckpoint({ pane });
          if (checkpoint?.recoveryRequired || checkpoint?.mutationAllowed === false) {
            return json(res, 409, { ok: false, error: 'recovery_required', pane, checkpoint });
          }
        }
        this.livePaneOps++;
        let result;
        try {
          result = await this.#withBackgroundPane(pane, async (wc, prepared) => {
          if (!wc || wc.isDestroyed?.()) {
            return { status: 503, payload: { ok: false, pane, error: 'pane_unavailable' } };
          }
          if (requestUrl.pathname === '/v1/capture-inline') {
            const maxWidth = Math.max(320, Math.min(1400,
              Math.round(Number(body?.width) || 1100)));
            const quality = Math.max(30, Math.min(85,
              Math.round(Number(body?.quality) || 55)));
            let jpeg; let size = { width: 0, height: 0 };
            let outSize = size;
            try {
              let image = await wc.capturePage();
              size = typeof image.getSize === 'function'
                ? image.getSize() : size;
              if (!size.width) throw new Error('capture_empty');
              if (size.width > maxWidth && typeof image.resize === 'function') {
                image = image.resize({ width: maxWidth, quality: 'good' });
              }
              outSize = typeof image.getSize === 'function'
                ? image.getSize() : size;
              jpeg = typeof image.toJPEG === 'function'
                ? image.toJPEG(quality) : image.toPNG();
            } catch {
              // Painel atras do palco/oculto: capturePage falha no
              // Electron; CDP captura a superficie mesmo assim (#623).
              const shot = await this.#withDebugger(wc, () =>
                wc.debugger.sendCommand('Page.captureScreenshot', {
                  format: 'jpeg', quality, captureBeyondViewport: false,
                }));
              jpeg = Buffer.from(shot.data, 'base64');
              const metrics = await wc.executeJavaScript(
                '({width: innerWidth, height: innerHeight})', true).catch(() => null);
              size = metrics?.width ? metrics : size;
              outSize = size;
            }
            return { status: 200, payload: {
              ok: true, pane, format: 'jpeg',
              title: typeof wc.getTitle === 'function' ? wc.getTitle() : null,
              url: typeof wc.getURL === 'function' ? wc.getURL() : null,
              width: outSize.width || null, height: outSize.height || null,
              viewport: { width: size.width || null, height: size.height || null },
              wasSuspended: prepared?.wasSuspended === true,
              bytes: jpeg.length, data: jpeg.toString('base64'),
            } };
          }
          const kind = String(body.kind || '');
          const x = Math.max(0, Math.round(Number(body.x) || 0));
          const y = Math.max(0, Math.round(Number(body.y) || 0));
          if (kind === 'click') {
            wc.sendInputEvent({ type: 'mouseMove', x, y });
            wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
            wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
          } else if (kind === 'scroll') {
            const deltaY = Math.max(-2400, Math.min(2400, Number(body.deltaY) || 0));
            wc.sendInputEvent({ type: 'mouseWheel', x, y, deltaX: 0, deltaY });
          } else if (kind === 'text') {
            const text = String(body.text || '').slice(0, 2000);
            if (!text) return { status: 400, payload: { ok: false, error: 'empty_text' } };
            await wc.insertText(text);
          } else if (kind === 'key') {
            const allowed = new Set(['Enter', 'Escape', 'Tab', 'Backspace',
              'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
              'Home', 'End', 'PageUp', 'PageDown']);
            const keyCode = String(body.key || '');
            if (!allowed.has(keyCode)) {
              return { status: 400, payload: { ok: false, error: 'unsupported_key' } };
            }
            wc.sendInputEvent({ type: 'keyDown', keyCode });
            wc.sendInputEvent({ type: 'keyUp', keyCode });
          } else {
            return { status: 400, payload: { ok: false, error: 'unsupported_kind' } };
          }
          return { status: 200, payload: { ok: true, pane, kind } };
          });
        } finally { this.livePaneOps--; }
        return json(res, result.status, result.payload);
      }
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
        '/v1/inline-input',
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
