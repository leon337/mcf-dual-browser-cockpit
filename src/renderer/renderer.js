const api = window.cockpit;

const cockpitWorkspace = document.getElementById('cockpitWorkspace');
const sidePaneHost = document.getElementById('sidePaneHost');
const stageTabs = document.getElementById('stageTabs');
const paneGrid = document.getElementById('paneGrid');
const paneCountLabel = document.getElementById('paneCountLabel');
const addChatButton = document.getElementById('addChatButton');
const addChatProvider = document.getElementById('addChatProvider');
const addChatProfile = document.getElementById('addChatProfile');
const chatStatus = document.getElementById('chatStatus');
const workspaceStatus = document.getElementById('workspaceStatus');
const bridgeButton = document.getElementById('bridgeButton');
const copyTokenButton = document.getElementById('copyTokenButton');
const activity = document.getElementById('activity');
const toast = document.getElementById('toast');
const controlCenter = document.getElementById('controlCenter');
const controlCenterButton = document.getElementById('controlCenterButton');

let ratio = 0.36;
let maxPanes = 16;
let stageMode = '1x';
let pinnedPaneId = 'chat';
let maximizedPaneId = null;
let stagePaneOrder = [];
let visibleStageIds = [];
let agentActivePaneId = null;
let controlOwner = 'agent';
let paneList = [];
let toastTimer = null;
let refreshTimer = null;
let refreshQueued = false;
let refreshing = false;
let controlOpen = false;
let compactChrome = true;
let visibleBaton = true;
let batonList = [];
let gridProportionsByMode = null;
let framelessWindow = true;
let windowMaximized = false;
let dividerDrag = null;
let gridSendQueued = false;
const GRID_GAP = 8;
const GRID_MIN_PROPORTION = 0.12;
const STAGE_SHAPES = {
  '1x': { columns: 1, rows: 1 }, '2x': { columns: 2, rows: 1 },
  '2x2': { columns: 2, rows: 2 }, '3x2': { columns: 3, rows: 2 },
  '3x3': { columns: 3, rows: 3 },
};
let paletteOpen = false;
let paletteIndex = 0;
let paletteItems = [];
let currentControlPage = 'overview';
let controlMetadata = { settings: null, instanceId: null, agentProfile: null, version: '0.7.0' };
let latestSnapshot = null;
const states = Object.create(null);
const PAGE_COPY = {
  overview: ['Visão geral', 'Estado operacional do cockpit, bridge e runtime local.'],
  observability: ['Observabilidade', 'Eventos locais, estados das missões, identidades e evidências resumidas.'],
  capabilities: ['Mecanismos', 'Inventário verificável de controles, IPC e Bridge.'],
  settings: ['Configurações', 'Preferências persistidas para inicialização e monitoramento.'],
};

function setToast(message, type = '') {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.className = `toast show ${type}`;
  toastTimer = setTimeout(() => { toast.className = 'toast'; }, 3300);
}

function element(tag, className = '', text = '') {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined && text !== null) item.textContent = String(text);
  return item;
}

function clearAndAppend(parent, children) {
  parent.replaceChildren(...children);
}

function displayTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function displayDateTime(value) {
  if (!value) return 'sem registro';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'sem registro';
  return date.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function stateTone(value) {
  const state = String(value || '').toUpperCase();
  if (['READY', 'COMPLETED', 'RESULT_CAPTURED', 'ACTIVE', 'ONLINE', 'CONNECTED', 'DELIVERED', 'ACCEPTED'].includes(state)) return 'good';
  if (['FAILED', 'UNVERIFIED', 'REJECTED', 'INTERRUPTED', 'ERROR', 'OFFLINE', 'CANCELLED_BY_AUTHORITY'].includes(state)) return 'bad';
  if (['RECOVERING', 'QUEUED', 'WORKING', 'INITIALIZING', 'PAUSED', 'CANCEL_REQUESTED'].includes(state)) return 'warn';
  return '';
}

function statePill(value) {
  const name = String(value || 'UNKNOWN').replaceAll('_', ' ');
  return element('span', `state-pill ${stateTone(value)}`, name);
}

function renderStatusRows(targetId, rows) {
  const target = document.getElementById(targetId);
  clearAndAppend(target, rows.map(([label, value, tone]) => {
    const row = element('div', 'status-row');
    row.append(element('span', 'status-label', label));
    const valueNode = element('span', 'status-value');
    if (tone) valueNode.append(statePill(value));
    else valueNode.textContent = String(value ?? '—');
    row.append(valueNode);
    return row;
  }));
}

function stageShapeFor(mode, visibleCount) {
  const shape = STAGE_SHAPES[mode] || STAGE_SHAPES['1x'];
  if (visibleCount <= 1) return { columns: 1, rows: 1 };
  const columns = Math.min(shape.columns, visibleCount);
  return { columns, rows: Math.min(shape.rows, Math.ceil(visibleCount / columns)) };
}

function normalizeProps(values, count) {
  if (count <= 1) return [1];
  const raw = Array.isArray(values) ? values : [];
  const weights = Array.from({ length: count }, (_, index) => {
    const value = Number(raw[index]);
    return Number.isFinite(value) && value > 0 ? value : 1 / count;
  });
  const total = weights.reduce((sum, value) => sum + value, 0);
  return weights.map(value => value / total);
}

// Full-shape proportions for the current grade (persisted by the main
// process; equal shares until a divider is dragged).
function currentGridProps() {
  const shape = STAGE_SHAPES[stageMode] || STAGE_SHAPES['1x'];
  const saved = gridProportionsByMode?.[stageMode] || {};
  return {
    columns: normalizeProps(saved.columns, shape.columns),
    rows: normalizeProps(saved.rows, shape.rows),
  };
}

function usedProps(axis, usedCount) {
  const full = currentGridProps()[axis];
  if (usedCount >= full.length) return full;
  return normalizeProps(full.slice(0, usedCount), usedCount);
}

// Moves the boundary between tracks index/index+1, neighbours keep at
// least GRID_MIN_PROPORTION (mirrors adjustGridProportions in main).
function adjustPairProps(values, index, deltaFraction) {
  const proportions = [...values];
  const pair = proportions[index] + proportions[index + 1];
  const min = Math.min(GRID_MIN_PROPORTION, pair / 2);
  const next = Math.min(pair - min, Math.max(min, proportions[index] + deltaFraction));
  proportions[index] = next;
  proportions[index + 1] = pair - next;
  return proportions;
}

function applyPaneGridLayout(visibleCount = visibleStageIds.length) {
  const hasPinned = Boolean(pinnedPaneId && paneList.some(p => p.id === pinnedPaneId));
  const hasStage = paneList.some(p => p.id !== pinnedPaneId);
  if (hasPinned && hasStage && !maximizedPaneId) {
    const first = Number(ratio.toFixed(4));
    const second = Number((1 - ratio).toFixed(4));
    cockpitWorkspace.style.gridTemplateColumns = `minmax(0, ${first}fr) minmax(0, ${second}fr)`;
  } else {
    cockpitWorkspace.style.gridTemplateColumns = 'minmax(0, 1fr)';
  }
  const { columns: cols, rows } = stageShapeFor(stageMode, visibleCount);
  const colProps = usedProps('columns', cols);
  const rowProps = usedProps('rows', rows);
  paneGrid.style.gridTemplateColumns = colProps.map(v => `minmax(0, ${v.toFixed(4)}fr)`).join(' ');
  paneGrid.style.gridTemplateRows = rowProps.map(v => `minmax(0, ${v.toFixed(4)}fr)`).join(' ');
  document.querySelectorAll('[data-stage-mode]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.stageMode === stageMode);
  });
  positionDividers(cols, rows, colProps, rowProps);
}

// Divider handles live in the 8px gaps between cells, the only renderer
// area not covered by the native WebContentsViews.
function buildDividers() {
  const host = document.getElementById('gridDividers');
  if (!host || dividerDrag) return;
  const { columns: cols, rows } = stageShapeFor(stageMode, visibleStageIds.length);
  const handles = [];
  if (!maximizedPaneId) {
    for (let index = 0; index < cols - 1; index += 1) {
      handles.push(makeDividerHandle('columns', index));
    }
    for (let index = 0; index < rows - 1; index += 1) {
      handles.push(makeDividerHandle('rows', index));
    }
  }
  host.replaceChildren(...handles);
  const pinned = document.getElementById('pinnedDivider');
  const hasPinned = Boolean(pinnedPaneId && paneList.some(p => p.id === pinnedPaneId));
  const hasStage = paneList.some(p => p.id !== pinnedPaneId);
  pinned?.classList.toggle('hidden', !(hasPinned && hasStage && !maximizedPaneId));
}

function makeDividerHandle(axis, index) {
  const handle = element('div', `grid-divider ${axis === 'columns' ? 'vertical' : 'horizontal'}`);
  handle.dataset.dividerAxis = axis;
  handle.dataset.dividerIndex = String(index);
  handle.title = 'Arraste para ajustar a grade · duplo clique restaura esta grade';
  handle.addEventListener('pointerdown', event => startDividerDrag(event, handle, axis, index));
  handle.addEventListener('dblclick', event => { event.preventDefault(); resetCurrentGrade(); });
  return handle;
}

function positionDividers(cols, rows, colProps, rowProps) {
  const host = document.getElementById('gridDividers');
  if (!host) return;
  const expected = maximizedPaneId ? 0 : (cols - 1) + (rows - 1);
  if (!dividerDrag && host.children.length !== expected) buildDividers();
  const gridLeft = paneGrid.offsetLeft;
  const gridTop = paneGrid.offsetTop;
  const innerWidth = Math.max(1, paneGrid.clientWidth - GRID_GAP * (cols - 1));
  const innerHeight = Math.max(1, paneGrid.clientHeight - GRID_GAP * (rows - 1));
  for (const handle of host.children) {
    const index = Number(handle.dataset.dividerIndex);
    if (handle.dataset.dividerAxis === 'columns') {
      const before = colProps.slice(0, index + 1).reduce((sum, v) => sum + v, 0);
      handle.style.left = `${gridLeft + before * innerWidth + GRID_GAP * index}px`;
      handle.style.top = `${gridTop}px`;
      handle.style.width = `${GRID_GAP}px`;
      handle.style.height = `${paneGrid.clientHeight}px`;
    } else {
      const before = rowProps.slice(0, index + 1).reduce((sum, v) => sum + v, 0);
      handle.style.top = `${gridTop + before * innerHeight + GRID_GAP * index}px`;
      handle.style.left = `${gridLeft}px`;
      handle.style.height = `${GRID_GAP}px`;
      handle.style.width = `${paneGrid.clientWidth}px`;
    }
  }
  const pinned = document.getElementById('pinnedDivider');
  if (pinned && !pinned.classList.contains('hidden')) {
    pinned.style.left = `${sidePaneHost.clientWidth}px`;
    pinned.style.width = `${GRID_GAP}px`;
  }
}

async function sendGridProportions(final = false) {
  const props = currentGridProps();
  const result = await api.layout.setGridProportions({
    mode: stageMode, columns: props.columns, rows: props.rows,
  });
  if (result?.ok && final && result.gridProportions) {
    gridProportionsByMode = { ...(gridProportionsByMode || {}), [stageMode]: result.gridProportions };
    applyPaneGridLayout();
  }
  return result;
}

function queueGridSend() {
  if (gridSendQueued) return;
  gridSendQueued = true;
  requestAnimationFrame(() => {
    gridSendQueued = false;
    if (dividerDrag) sendGridProportions();
  });
}

function startDividerDrag(event, handle, axis, index) {
  event.preventDefault();
  const { columns: cols, rows } = stageShapeFor(stageMode, visibleStageIds.length);
  const inner = axis === 'columns'
    ? Math.max(1, paneGrid.clientWidth - GRID_GAP * (cols - 1))
    : Math.max(1, paneGrid.clientHeight - GRID_GAP * (rows - 1));
  dividerDrag = {
    axis, index, inner,
    startPos: axis === 'columns' ? event.clientX : event.clientY,
    startProps: currentGridProps()[axis],
    mode: stageMode,
  };
  handle.setPointerCapture(event.pointerId);
  handle.classList.add('dragging');
  const move = moveEvent => {
    if (!dividerDrag) return;
    const pos = axis === 'columns' ? moveEvent.clientX : moveEvent.clientY;
    const delta = (pos - dividerDrag.startPos) / dividerDrag.inner;
    const next = adjustPairProps(dividerDrag.startProps, index, delta);
    gridProportionsByMode = {
      ...(gridProportionsByMode || {}),
      [dividerDrag.mode]: { ...currentGridProps(), [axis]: next },
    };
    applyPaneGridLayout();
    queueGridSend();
  };
  const up = () => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', up);
    handle.removeEventListener('pointercancel', up);
    handle.classList.remove('dragging');
    dividerDrag = null;
    sendGridProportions(true);
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', up);
  handle.addEventListener('pointercancel', up);
}

async function resetCurrentGrade() {
  const shape = STAGE_SHAPES[stageMode] || STAGE_SHAPES['1x'];
  gridProportionsByMode = {
    ...(gridProportionsByMode || {}),
    [stageMode]: {
      columns: normalizeProps(null, shape.columns),
      rows: normalizeProps(null, shape.rows),
    },
  };
  applyPaneGridLayout();
  await sendGridProportions(true);
  setToast(`Grade ${stageMode} restaurada para proporções iguais.`, 'ok');
}

function applyWindowState(state) {
  if (!state) return;
  if ('frameless' in state) framelessWindow = state.frameless !== false;
  if ('maximized' in state) windowMaximized = state.maximized === true;
  document.body.classList.toggle('frameless', framelessWindow);
  document.body.classList.toggle('window-maximized', windowMaximized);
  const button = document.getElementById('windowMaximize');
  if (button) {
    button.textContent = windowMaximized ? '❐' : '□';
    button.title = windowMaximized ? 'Restaurar janela' : 'Maximizar janela';
    button.setAttribute('aria-label', button.title);
  }
}

function setRatio(next, notify = true) {
  ratio = Math.min(0.72, Math.max(0.28, Number(next) || 0.36));
  applyPaneGridLayout();
  if (notify) api.layout.setSplit(ratio);
}

function selectPreset(name) {
  document.querySelectorAll('[data-preset]').forEach(btn => btn.classList.toggle('active', btn.dataset.preset === name));
}

function selectPresetForRatio(value) {
  const preset = Math.abs(value - 0.65) < 0.025 ? 'leandro'
    : Math.abs(value - 0.35) < 0.025 ? 'mestre' : Math.abs(value - 0.5) < 0.025 ? 'balanced' : '';
  selectPreset(preset);
}

function providerMeta(provider) {
  if (provider === 'gemini') return { letter: 'G', engine: 'Google Gemini', badgeClass: 'agent', defaultUrl: 'https://gemini.google.com/app' };
  if (provider === 'web') return { letter: 'W', engine: 'Web · Workspace', badgeClass: 'web', defaultUrl: 'https://www.google.com/' };
  return { letter: 'C', engine: 'OpenAI ChatGPT', badgeClass: 'human', defaultUrl: 'https://chatgpt.com/' };
}

const CORE_PANE_IDS = ['chat', 'workspace'];

function applyCompactChrome(value) {
  compactChrome = value !== false;
  document.body.classList.toggle('compact-chrome', compactChrome);
}

function shortPaneName(pane) {
  const raw = String(pane?.label || pane?.id || '?');
  return raw.replace(/^Muse\s*·\s*/i, '').replace(/\s+MCF$/i, '').replace(/\s*·.*$/, '').trim() || raw;
}

// Chips order: agents first (keys 1-7), core ChatGPT/Gemini last (recolhiveis
// via foco num agente, que maximiza o palco e esconde o painel fixo).
function chipOrder(orderedStage) {
  const byId = new Map(paneList.map(p => [p.id, p]));
  const agents = orderedStage.filter(id => !CORE_PANE_IDS.includes(id));
  const core = paneList.map(p => p.id).filter(id => CORE_PANE_IDS.includes(id));
  const rest = orderedStage.filter(id => CORE_PANE_IDS.includes(id) && !core.includes(id));
  if (pinnedPaneId && byId.has(pinnedPaneId) && !agents.includes(pinnedPaneId) && !core.includes(pinnedPaneId)) {
    agents.unshift(pinnedPaneId);
  }
  return [...agents, ...core, ...rest].filter(id => byId.has(id));
}

// Bastao visivel (#614): badge no chip do detentor, tooltip com
// missao/revisor/aprovador. Nao aumenta o chrome (badge dentro do chip).
function batonsForPane(pane) {
  if (!visibleBaton) return [];
  const norm = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const label = String(pane?.label || '')
    .replace(/^Muse\s*·\s*/i, '').replace(/\s+MCF$/i, '').replace(/\s*·.*$/, '');
  const candidates = [pane?.id, pane?.profileId, pane?.label, label].map(norm);
  const profile = norm(pane?.profileId);
  return batonList.filter((baton) => {
    const holder = norm(baton?.holder);
    return holder && (candidates.includes(holder)
      || profile.endsWith(' ' + holder) || profile === 'muse ' + holder);
  });
}

function renderAgentChips(orderedStage) {
  const host = document.getElementById('agentChips');
  if (!host) return;
  const byId = new Map(paneList.map(p => [p.id, p]));
  const nodes = chipOrder(orderedStage).map((id, index) => {
    const pane = byId.get(id);
    const isCore = CORE_PANE_IDS.includes(id);
    const isVisible = id === pinnedPaneId || visibleStageIds.includes(id);
    const isAgent = agentActivePaneId === id;
    const isAuth = Boolean(pane.requiresAuth || states[id]?.requiresAuth);
    const isSuspended = pane.suspended === true;
    const heldBatons = batonsForPane(pane);
    const chip = element('button',
      `agent-chip ${isCore ? 'core' : ''} ${isVisible ? 'visible' : ''} ${isAgent ? 'agent-active' : ''} ${isAuth ? 'auth-required' : ''} ${isSuspended ? 'suspended' : ''} ${heldBatons.length ? 'baton-holder' : ''}`);
    chip.type = 'button';
    chip.dataset.focusPane = id;
    chip.title = `${pane.label || id} · perfil ${pane.profileId || '?'}`
      + heldBatons.map(baton => `\n⚑ Bastao ${baton.missionId}: detentor ${baton.holder}`
        + ` · revisor ${baton.reviewer || '-'} · aprovador ${baton.approver || '-'}`
        + ` · estado ${baton.state || '-'}`).join('')
      + `${isSuspended ? ' · suspenso (clique para retomar)' : ''}`
      + `${pane.url ? ' · ' + pane.url : ''} · tecla ${index + 1}`;
    const avatar = element('span', `agent-avatar ${providerMeta(pane.provider).badgeClass}`,
      shortPaneName(pane).slice(0, 1).toUpperCase());
    const dot = element('span', `dot ${isAgent ? 'ok' : isAuth ? 'warn' : isVisible ? 'warn' : ''}`);
    chip.append(avatar, element('span', 'agent-chip-name', shortPaneName(pane)), dot);
    if (isAuth) chip.append(element('span', 'stage-tab-auth', 'LOGIN'));
    if (isSuspended) chip.append(element('span', 'agent-chip-suspended', '⏸'));
    if (heldBatons.length) chip.append(element('span', 'agent-chip-baton', '⚑'));
    return chip;
  });
  host.replaceChildren(...nodes);
}

async function focusPaneById(id) {
  if (!id) return;
  const result = await api.browser.focusPane(id);
  if (result?.ok) renderPaneGrid(result.states || paneList, result.stage || null);
}

function buildPaneShell(pane, isPinned) {
  const info = providerMeta(pane.provider);
  const shell = element('article', 'pane-shell');
  shell.title = `${pane.label || pane.id} · perfil ${pane.profileId || '?'}${pane.url ? ' · ' + pane.url : ''}`;
  shell.dataset.paneShell = pane.id;
  shell.dataset.provider = pane.provider;
  shell.dataset.profileId = pane.profileId;
  if (agentActivePaneId === pane.id) shell.classList.add('agent-active');
  if (pane.requiresAuth) shell.classList.add('auth-required');

  const toolbar = element('div', 'pane-toolbar');
  const meta = element('div', 'pane-meta');
  const badge = element('span', `owner-badge ${info.badgeClass}`, info.letter);
  const label = element('span', 'pane-name', pane.label || info.engine);
  label.dataset.paneTitle = pane.id;
  const engine = element('span', 'engine', isPinned ? 'Painel fixo' : info.engine);
  meta.append(badge, label, engine);
  if (agentActivePaneId === pane.id) {
    meta.append(element('span', 'agent-live-pill', 'AGENTE'));
  }
  const authPill = element('span', `auth-required-pill ${pane.requiresAuth ? '' : 'hidden'}`, 'LOGIN');
  authPill.dataset.authPillFor = pane.id;
  authPill.title = 'Tela de login detectada neste painel';
  meta.append(authPill);
  const loading = element('span', 'loading-label idle', pane.loading ? 'carregando…' : 'pronto');
  loading.dataset.loadingFor = pane.id;
  meta.append(loading);

  const pinBtn = element('button', `pane-pin ${isPinned ? 'pinned' : ''}`, '📌');
  pinBtn.type = 'button';
  pinBtn.title = isPinned ? 'Painel fixado na lateral esquerda' : 'Fixar este painel na lateral esquerda';
  pinBtn.dataset.pinPane = pane.id;
  meta.append(pinBtn);

  const isMaximized = maximizedPaneId === pane.id;
  const maxBtn = element('button', `pane-maximize ${isMaximized ? 'active' : ''}`, isMaximized ? '⤢' : '⛶');
  maxBtn.type = 'button';
  maxBtn.title = isMaximized ? 'Restaurar painéis' : 'Maximizar este painel';
  maxBtn.dataset.maximizePane = pane.id;
  meta.append(maxBtn);

  if (!CORE_PANE_IDS.includes(pane.id) && pane.suspended !== true) {
    const suspendBtn = element('button', 'pane-suspend', '⏸');
    suspendBtn.type = 'button';
    suspendBtn.title = 'Suspender painel (libera memória; login preservado, clique no agente retoma)';
    suspendBtn.dataset.suspendPane = pane.id;
    meta.append(suspendBtn);
  }

  const menuBtn = element('button', 'pane-menu-btn', '⋯');
  menuBtn.type = 'button';
  menuBtn.title = `Endereço e ações · ${pane.url || info.defaultUrl}`;
  menuBtn.dataset.menuPane = pane.id;
  meta.append(menuBtn);

  if (!CORE_PANE_IDS.includes(pane.id)) {
    const close = element('button', 'pane-close', '×');
    close.type = 'button';
    close.title = 'Fechar este painel';
    close.dataset.closePane = pane.id;
    meta.append(close);
  }

  const nav = element('div', 'nav-row');
  const addNav = (action, text, title) => {
    const button = element('button', `nav ${action === 'home' ? 'home' : ''}`, text);
    button.type = 'button'; button.title = title;
    button.dataset.pane = pane.id; button.dataset.action = action;
    nav.append(button);
  };
  addNav('back', '←', 'Voltar');
  addNav('forward', '→', 'Avançar');
  addNav('reload', '↻', 'Recarregar');
  addNav('home', '⌂', 'Página inicial');
  const address = element('input', 'pane-address');
  address.type = 'text'; address.autocomplete = 'off'; address.spellcheck = false;
  address.value = pane.url || info.defaultUrl;
  address.setAttribute('aria-label', `Endereço ou pesquisa do painel ${pane.label || pane.id}`);
  address.dataset.addressFor = pane.id;
  nav.append(address);
  const go = element('button', 'go', 'IR');
  go.type = 'button'; go.title = 'Abrir endereço ou pesquisa'; go.dataset.goFor = pane.id;
  nav.append(go);
  addNav('devtools', '</>', 'DevTools');
  const external = element('button', 'nav', '↗');
  external.type = 'button'; external.title = 'Abrir no navegador padrão'; external.dataset.external = pane.id;
  nav.append(external);
  const takeover = element('button', 'nav pane-takeover', '✋');
  takeover.type = 'button';
  takeover.title = 'Assumir controle manual (pausa o agente) ou devolver ao agente';
  takeover.dataset.takeoverPane = pane.id;
  nav.append(takeover);
  const addZoom = (action, text, title) => {
    const button = element('button', 'nav pane-zoom', text);
    button.type = 'button'; button.title = title;
    button.dataset.zoomPane = pane.id; button.dataset.zoomAction = action;
    nav.append(button);
  };
  addZoom('out', 'A−', 'Diminuir zoom do painel (Ctrl+−)');
  addZoom('in', 'A+', 'Aumentar zoom do painel (Ctrl++)');
  addZoom('reset', 'A⟲', 'Resetar zoom do painel (Ctrl+0)');
  const menuClose = element('button', 'nav pane-menu-close', '⋯');
  menuClose.type = 'button'; menuClose.title = 'Fechar menu do painel';
  menuClose.dataset.menuPane = pane.id;
  nav.append(menuClose);
  toolbar.append(meta, nav);
  const empty = element('div', 'pane-empty',
    pane.suspended === true ? '' : pane.loading ? 'Carregando…' : 'Sessão persistente pronta');
  if (pane.suspended === true) {
    const resume = element('button', 'pane-resume', `⏸ ${shortPaneName(pane)} suspenso — clique para retomar`);
    resume.type = 'button';
    resume.title = 'Retomar painel (login preservado no perfil isolado)';
    resume.dataset.focusPane = pane.id;
    empty.append(resume);
  }
  shell.append(toolbar, empty);
  return shell;
}

function renderPaneGrid(panes, stageMeta = null) {
  paneList = Array.isArray(panes) ? panes : [];
  if (stageMeta) {
    if (Number.isInteger(stageMeta.maxPanes)) maxPanes = stageMeta.maxPanes;
    if (stageMeta.stageMode) stageMode = stageMeta.stageMode;
    if ('pinnedPaneId' in stageMeta) pinnedPaneId = stageMeta.pinnedPaneId;
    if ('maximizedPaneId' in stageMeta) maximizedPaneId = stageMeta.maximizedPaneId;
    if (Array.isArray(stageMeta.stagePaneOrder)) stagePaneOrder = stageMeta.stagePaneOrder;
    if (Array.isArray(stageMeta.visibleStageIds)) visibleStageIds = stageMeta.visibleStageIds;
    if ('agentActivePaneId' in stageMeta) agentActivePaneId = stageMeta.agentActivePaneId;
    if (stageMeta.controlOwner) controlOwner = stageMeta.controlOwner;
    if ('compactChrome' in stageMeta) applyCompactChrome(stageMeta.compactChrome);
    if ('visibleBaton' in stageMeta) visibleBaton = stageMeta.visibleBaton !== false;
    if (Array.isArray(stageMeta.batons)) batonList = stageMeta.batons;
    if (stageMeta.gridProportions) gridProportionsByMode = stageMeta.gridProportions;
    if (stageMeta.window) applyWindowState(stageMeta.window);
  }

  const paneMap = new Map(paneList.map(p => [p.id, p]));
  if (!pinnedPaneId || !paneMap.has(pinnedPaneId)) {
    pinnedPaneId = paneMap.has('chat') ? 'chat' : (paneList[0]?.id ?? null);
  }
  if (maximizedPaneId && !paneMap.has(maximizedPaneId)) {
    maximizedPaneId = null;
  }
  const orderedStage = [
    ...stagePaneOrder.filter(id => id !== pinnedPaneId && paneMap.has(id)),
    ...paneList.map(p => p.id).filter(id => id !== pinnedPaneId && !stagePaneOrder.includes(id)),
  ];
  const shape = STAGE_SHAPES[stageMode] || STAGE_SHAPES['1x'];
  const slotLimit = shape.columns * shape.rows;
  // Suspended panes occupy no grid cell (chip only).
  visibleStageIds = maximizedPaneId
    ? [maximizedPaneId]
    : orderedStage.filter(id => paneMap.get(id)?.suspended !== true).slice(0, slotLimit);

  const count = paneList.length;
  paneCountLabel.textContent = `${count} / ${maxPanes} painéis`;
  addChatButton.disabled = count >= maxPanes;
  addChatButton.title = count >= maxPanes ? `Limite de ${maxPanes} painéis atingido` : 'Abrir novo painel no palco';

  const selectedProvider = addChatProvider.value || 'web';
  addChatProfile.replaceChildren();
  if (selectedProvider === 'web' || selectedProvider === 'gemini') {
    addChatProfile.add(new Option('Logins salvos (Workspace)', 'workspace-shared'));
  } else if (selectedProvider === 'chatgpt') {
    addChatProfile.add(new Option('Login salvo (ChatGPT)', 'chat-main'));
  }
  addChatProfile.add(new Option('Nova sessão isolada', 'new'));
  for (const pane of paneList.filter(item => item.provider === selectedProvider && !['workspace-shared', 'chat-main'].includes(item.profileId))) {
    addChatProfile.add(new Option(`Perfil de ${pane.label || pane.id}`, pane.profileId));
  }

  cockpitWorkspace.classList.toggle('has-maximized', Boolean(maximizedPaneId));
  const pinnedPane = !maximizedPaneId && pinnedPaneId ? paneMap.get(pinnedPaneId) : null;
  sidePaneHost.replaceChildren(...(pinnedPane ? [buildPaneShell(pinnedPane, true)] : []));

  const tabNodes = orderedStage.map(id => {
    const pane = paneMap.get(id);
    const isVisible = visibleStageIds.includes(id);
    const isAgent = agentActivePaneId === id;
    const isAuth = Boolean(pane.requiresAuth || states[id]?.requiresAuth);
    const isSuspended = pane.suspended === true;
    const tab = element('div', `stage-tab ${isVisible ? 'visible' : ''} ${isAgent ? 'agent-active' : ''} ${isAuth ? 'auth-required' : ''} ${isSuspended ? 'suspended' : ''}`);
    tab.dataset.focusPane = id;
    tab.title = `${pane.label || id}${isSuspended ? ' · suspenso (clique para retomar)' : ''}${pane.url ? ' · ' + pane.url : ''}`;
    const dot = element('span', `dot ${isAgent ? 'ok' : isAuth ? 'warn' : isVisible ? 'warn' : ''}`);
    const lbl = element('span', 'stage-tab-label', pane.label || id);
    const tabAuth = element('span', `stage-tab-auth ${isAuth ? '' : 'hidden'}`, 'LOGIN');
    tabAuth.dataset.tabAuthFor = id;
    tab.append(dot, lbl, tabAuth);
    if (!['chat', 'workspace'].includes(id) && !isSuspended) {
      const suspendBtn = element('button', 'stage-tab-suspend', '⏸');
      suspendBtn.type = 'button';
      suspendBtn.title = 'Suspender painel (libera memória; clique na aba retoma)';
      suspendBtn.dataset.suspendPane = id;
      tab.append(suspendBtn);
    }
    if (!['chat', 'workspace'].includes(id)) {
      const closeBtn = element('button', 'stage-tab-close', '×');
      closeBtn.type = 'button';
      closeBtn.title = 'Fechar painel';
      closeBtn.dataset.closePane = id;
      tab.append(closeBtn);
    }
    return tab;
  });
  stageTabs.replaceChildren(...tabNodes);
  renderAgentChips(orderedStage);

  const stageShells = visibleStageIds.map(id => buildPaneShell(paneMap.get(id), false));
  paneGrid.replaceChildren(...stageShells);
  buildDividers();
  applyPaneGridLayout(stageShells.length);

  workspaceStatus.textContent = `${count} painéis (${visibleStageIds.length} no palco · ${stageMode})`;
  const webCount = paneList.filter(item => item.provider === 'web').length;
  const chatCount = count - webCount;
  chatStatus.textContent = `${chatCount} chats · ${webCount} web · fixo: ${pinnedPane?.label || 'nenhum'}`;
  for (const pane of paneList) if (states[pane.id]) renderState(pane.id, states[pane.id], false);
}

function renderState(pane, state, refresh = true) {
  states[pane] = state;
  const requiresAuth = Boolean(state?.requiresAuth);
  const shell = [...cockpitWorkspace.querySelectorAll('[data-pane-shell]')].find(item => item.dataset.paneShell === pane);
  if (shell) {
    shell.classList.toggle('auth-required', requiresAuth);
    const authPill = shell.querySelector(`[data-auth-pill-for="${pane}"]`);
    if (authPill) {
      authPill.classList.toggle('hidden', !requiresAuth);
      authPill.title = state?.authStage ? `Tela de login detectada (${state.authStage})` : 'Tela de login detectada';
    }
    const loading = shell.querySelector(`[data-loading-for="${pane}"]`);
    if (loading) {
      loading.textContent = state.loading ? 'carregando…' : 'pronto';
      loading.classList.toggle('idle', !state.loading);
    }
    const address = shell.querySelector(`[data-address-for="${pane}"]`);
    if (address && document.activeElement !== address && state.url) address.value = state.url;
    const title = shell.querySelector(`[data-pane-title="${pane}"]`);
    if (title && state.title && !paneList.find(item => item.id === pane)?.label) title.textContent = state.title;
    shell.querySelectorAll(`[data-pane="${pane}"][data-action="back"]`).forEach(btn => btn.disabled = !state.canGoBack);
    shell.querySelectorAll(`[data-pane="${pane}"][data-action="forward"]`).forEach(btn => btn.disabled = !state.canGoForward);
  }
  const stageTab = stageTabs?.querySelector?.(`[data-focus-pane="${pane}"]`);
  if (stageTab) {
    stageTab.classList.toggle('auth-required', requiresAuth);
    const tabAuth = stageTab.querySelector(`[data-tab-auth-for="${pane}"]`);
    if (tabAuth) tabAuth.classList.toggle('hidden', !requiresAuth);
  }
  if (refresh && controlOpen) scheduleSnapshotRefresh();
}

async function refreshBridge() {
  const state = await api.bridge.getState();
  document.getElementById('instanceLabel').textContent = `INSTÂNCIA: ${state.instanceId} · LEANDRO + MESTRE`;
  const pauseButton = document.getElementById('pauseBridgeButton');
  pauseButton.textContent = state.paused ? 'RETOMAR' : 'PAUSAR';
  pauseButton.setAttribute('aria-pressed', String(state.paused));
  pauseButton.disabled = !state.enabled;
  const takeoverButton = document.getElementById('takeoverButton');
  if (takeoverButton) {
    const isHuman = state.paused;
    controlOwner = isHuman ? 'human' : 'agent';
    takeoverButton.textContent = compactChrome
      ? (isHuman ? 'DEVOLVER' : 'ASSUMIR')
      : (isHuman ? 'DEVOLVER AO AGENTE' : 'ASSUMIR CONTROLE');
    takeoverButton.classList.toggle('human', isHuman);
    takeoverButton.setAttribute('aria-pressed', String(isHuman));
  }
  bridgeButton.classList.toggle('on', state.enabled);
  bridgeButton.querySelector('span:last-child').textContent = state.enabled
    ? (compactChrome ? `Bridge ${state.port}` : `AGENT BRIDGE · ${state.port}`)
    : (compactChrome ? 'Bridge OFF' : 'AGENT BRIDGE OFF');
  copyTokenButton.classList.toggle('hidden', !state.enabled);
  if (state.enabled) activity.textContent = `Bridge local: 127.0.0.1:${state.port} · token efêmero`;
  else activity.textContent = 'Cockpit local · Bridge desligada';

  const settingsState = document.getElementById('settingsAutomationState');
  const settingsNote = document.getElementById('settingsAutomationNote');
  const settingsToggle = document.getElementById('settingsAutomationToggle');
  if (settingsState && settingsNote && settingsToggle) {
    settingsState.textContent = !state.enabled ? 'BRIDGE DESLIGADA' : state.paused ? 'AUTOMAÇÃO PAUSADA' : state.busy ? 'AÇÃO EM CURSO' : 'AUTOMAÇÃO LIBERADA';
    settingsNote.textContent = !state.enabled
      ? 'Ative a Agent Bridge na barra principal para habilitar o controle de pausa.'
      : state.paused
        ? 'Novas ações estão bloqueadas. Retomar libera novas ações; uma ação já iniciada não é cancelada.'
        : state.busy
          ? 'A bridge está executando uma ação. Pausar bloqueia novas ações, sem interromper a atual.'
          : 'A bridge está aceitando novas ações autorizadas.';
    settingsToggle.textContent = state.paused ? 'Retomar automação' : 'Pausar automação';
    settingsToggle.disabled = !state.enabled;
    settingsToggle.setAttribute('aria-pressed', String(state.paused));
  }
}

function renderEventRows(target, events, compact = false) {
  if (!events?.length) {
    target.replaceChildren(element('div', 'empty-state', 'Nenhum evento no buffer local.'));
    return;
  }
  const rows = events.map(event => {
    const row = element('div', 'event-row');
    row.append(element('span', 'event-time', displayTime(event.timestamp)));
    const details = element('div');
    details.append(element('div', 'event-name', event.type || 'EVENT'));
    const metaParts = [event.source, event.pane, event.agentId, event.state || event.status].filter(Boolean);
    details.append(element('span', 'event-meta', metaParts.join(' · ') || event.eventId || 'Evento local'));
    row.append(details);
    const tag = element('span', 'event-tag', event.authority || 'local');
    row.append(tag);
    return row;
  });
  if (compact) target.classList.add('compact-list');
  else target.classList.remove('compact-list');
  clearAndAppend(target, rows);
}

function renderOverview(snapshot) {
  const bridge = snapshot.bridge || {};
  const agents = snapshot.agents || [];
  const missions = snapshot.missions || [];
  const readyAgents = agents.filter(agent => agent.handshakeVerified && agent.state === 'READY').length;
  const activeStates = new Set(['QUEUED', 'DELIVERED', 'ACCEPTED', 'WORKING', 'RESULT_CAPTURED', 'RECOVERING']);
  const activeMissions = missions.filter(mission => activeStates.has(String(mission.state).toUpperCase())).length;
  const failedMissions = missions.filter(mission => ['FAILED', 'UNVERIFIED', 'REJECTED', 'INTERRUPTED'].includes(String(mission.state).toUpperCase())).length;

  const bridgeMetric = document.getElementById('bridgeMetric');
  bridgeMetric.textContent = bridge.enabled ? 'ONLINE' : 'OFF';
  bridgeMetric.className = `metric-value ${bridge.enabled ? 'good' : 'warn'}`;
  document.getElementById('bridgeMetricNote').textContent = bridge.enabled ? `127.0.0.1:${bridge.port}` : 'API HTTP não está escutando';
  const runtimeMetric = document.getElementById('runtimeMetric');
  runtimeMetric.textContent = agents.length && readyAgents === agents.length ? 'READY' : agents.length ? 'PARCIAL' : 'INICIALIZANDO';
  runtimeMetric.className = `metric-value ${agents.length && readyAgents === agents.length ? 'good' : 'warn'}`;
  document.getElementById('runtimeMetricNote').textContent = agents.length ? `${readyAgents}/${agents.length} handshakes verificados` : 'Nenhuma identidade retornada';
  document.getElementById('agentsMetric').textContent = String(agents.length);
  document.getElementById('agentsMetricNote').textContent = `${readyAgents} prontos · ${agents.length - readyAgents} pendentes`;
  const missionsMetric = document.getElementById('missionsMetric');
  missionsMetric.textContent = String(missions.length);
  missionsMetric.className = `metric-value ${failedMissions ? 'warn' : ''}`;
  document.getElementById('missionsMetricNote').textContent = `${activeMissions} em andamento · ${failedMissions} com falha/interrupção`;

  const totalPanes = (snapshot.panes || []).length;
  const paneReady = (snapshot.panes || []).filter(pane => pane.available).length;
  renderStatusRows('overviewStatusList', [
    ['Agent Bridge', bridge.enabled ? 'ONLINE' : 'OFF', bridge.enabled ? 'good' : 'warn'],
    ['Estado da automação', bridge.paused ? 'PAUSED' : bridge.busy ? 'WORKING' : 'IDLE', bridge.paused ? 'warn' : bridge.busy ? 'warn' : 'good'],
    ['Fila de ações', String(bridge.queueDepth ?? 0), ''],
    ['Painéis disponíveis', `${paneReady}/${totalPanes}`, paneReady === totalPanes && totalPanes > 0 ? 'good' : 'warn'],
    ['Perfil de agentes', bridge.agentProfile || controlMetadata.agentProfile || '—', ''],
    ['Última leitura', displayDateTime(snapshot.capturedAt), ''],
  ]);
  renderEventRows(document.getElementById('overviewEvents'), (snapshot.events || []).slice(0, 6), true);
}

function renderBridgeDetails(snapshot) {
  const bridge = snapshot.bridge || {};
  renderStatusRows('bridgeDetailList', [
    ['Estado HTTP', bridge.enabled ? 'ONLINE' : 'OFFLINE', bridge.enabled ? 'good' : 'warn'],
    ['Endereço', bridge.host || '127.0.0.1', ''],
    ['Porta ativa', bridge.port ?? 'nenhuma', ''],
    ['Instance ID', bridge.instanceId || '—', ''],
    ['Perfil', bridge.agentProfile || '—', ''],
    ['Automação', bridge.paused ? 'PAUSED' : bridge.busy ? 'BUSY' : 'IDLE', bridge.paused || bridge.busy ? 'warn' : 'good'],
    ['Profundidade da fila', bridge.queueDepth ?? 0, ''],
    ['Capturado em', displayDateTime(snapshot.capturedAt), ''],
  ]);

  const paneTarget = document.getElementById('paneList');
  clearAndAppend(paneTarget, (snapshot.panes || []).map(pane => {
    const wrapper = element('div', 'pane-item');
    const head = element('div', 'pane-item-head');
    head.append(element('span', 'pane-item-name', pane.label || pane.pane || pane.id || 'Chat'));
    head.append(statePill(pane.available ? pane.loading ? 'LOADING' : 'AVAILABLE' : 'OFFLINE'));
    wrapper.append(head);
    wrapper.append(element('span', 'event-meta', [pane.provider, pane.profileId].filter(Boolean).join(' · ')));
    wrapper.append(element('span', 'pane-item-url', pane.url || 'URL não disponível'));
    if (pane.title) wrapper.append(element('span', 'event-meta', pane.title));
    return wrapper;
  }));
}

function renderAgents(agents) {
  const target = document.getElementById('agentList');
  document.getElementById('agentCountLabel').textContent = String(agents.length);
  if (!agents.length) {
    target.replaceChildren(element('div', 'empty-state', 'O runtime não retornou identidades. Verifique o estado de inicialização.'));
    return;
  }
  clearAndAppend(target, agents.map(agent => {
    const row = element('div', 'record-row');
    const head = element('div', 'record-row-head');
    const left = element('div');
    left.append(element('div', 'record-title', agent.agentId || 'Agente sem nome'));
    left.append(element('div', 'record-subtitle', [agent.role, agent.pane, agent.sessionId ? `sessão ${agent.sessionId}…` : 'sem sessão'].filter(Boolean).join(' · ')));
    head.append(left);
    head.append(statePill(agent.state));
    row.append(head);
    row.append(element('div', 'record-subtitle', `Handshake: ${agent.handshakeVerified ? 'verificado' : 'pendente'} · Atualizado: ${displayDateTime(agent.updatedAt)}`));
    if (agent.reconciliationRequired) row.append(element('div', 'record-warning', `Reconciliação exigida: ${agent.reconciliationRequired}`));
    if (agent.lastError) row.append(element('div', 'record-warning', agent.lastError));
    return row;
  }));
}

function renderMissions(missions) {
  const target = document.getElementById('missionList');
  document.getElementById('missionCountLabel').textContent = String(missions.length);
  if (!missions.length) {
    target.replaceChildren(element('div', 'empty-state', 'Nenhuma missão local registrada nesta instância.'));
    return;
  }
  clearAndAppend(target, [...missions].slice().reverse().slice(0, 100).map(mission => {
    const row = element('div', 'record-row');
    const head = element('div', 'record-row-head');
    const left = element('div');
    left.append(element('div', 'record-title', mission.missionId || 'Missão sem ID'));
    left.append(element('div', 'record-subtitle', [mission.agentId, mission.pane, `tentativa ${mission.attemptNumber || 1}`].filter(Boolean).join(' · ')));
    head.append(left);
    head.append(statePill(mission.state));
    row.append(head);
    row.append(element('div', 'record-subtitle', `Atualizada: ${displayDateTime(mission.updatedAt || mission.createdAt)} · envelope ${(mission.envelopeId || '').slice(0, 12)}`));
    if (mission.reconciliationRequired) row.append(element('div', 'record-warning', 'Execução exige reconciliação antes de nova tentativa.'));
    if (mission.lastError) row.append(element('div', 'record-warning', mission.lastError));
    return row;
  }));
}

function renderReceipts(receipts) {
  const target = document.getElementById('receiptList');
  document.getElementById('receiptCountLabel').textContent = String(receipts.length);
  if (!receipts.length) {
    target.replaceChildren(element('div', 'empty-state', 'Ainda não existem receipts no runtime.'));
    return;
  }
  clearAndAppend(target, receipts.map(receipt => {
    const row = element('div', 'record-row');
    const head = element('div', 'record-row-head');
    const left = element('div');
    left.append(element('div', 'record-title', receipt.kind || 'RECEIPT'));
    left.append(element('div', 'record-subtitle', [receipt.agentId, receipt.envelopeId ? `envelope ${receipt.envelopeId.slice(0, 12)}` : ''].filter(Boolean).join(' · ')));
    head.append(left);
    head.append(statePill(receipt.status));
    row.append(head);
    row.append(element('div', 'record-subtitle', displayDateTime(receipt.createdAt)));
    return row;
  }));
}

async function refreshControlSnapshot() {
  if (refreshing) {
    refreshQueued = true;
    return;
  }
  refreshing = true;
  try {
    const snapshot = await api.bridge.getObservability();
    if (!snapshot || snapshot.ok === false) {
      document.getElementById('lastRefresh').textContent = 'Leitura indisponível';
      return;
    }
    latestSnapshot = snapshot;
    renderOverview(snapshot);
    renderBridgeDetails(snapshot);
    renderAgents(snapshot.agents || []);
    renderMissions(snapshot.missions || []);
    renderEventRows(document.getElementById('eventFeed'), snapshot.events || []);
    renderReceipts(snapshot.receipts || []);
    document.getElementById('eventCountLabel').textContent = String((snapshot.events || []).length);
    document.getElementById('lastRefresh').textContent = `Atualizado às ${displayTime(snapshot.capturedAt)}`;
    await refreshBridge();
  } catch (error) {
    document.getElementById('lastRefresh').textContent = 'Falha na leitura local';
    if (controlOpen) setToast(`Observabilidade indisponível: ${error.message}`, 'error');
  } finally {
    refreshing = false;
    if (refreshQueued) {
      refreshQueued = false;
      if (controlOpen) scheduleSnapshotRefresh();
    }
  }
}

function scheduleSnapshotRefresh() {
  if (!controlOpen) return;
  clearTimeout(window.__mcfRefreshDebounce);
  window.__mcfRefreshDebounce = setTimeout(() => { refreshControlSnapshot(); }, 180);
}

function configureAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  const interval = Number(controlMetadata.settings?.refreshIntervalMs) || 3000;
  refreshTimer = setInterval(() => {
    if (controlOpen) refreshControlSnapshot();
  }, interval);
}

function switchControlPage(name) {
  if (!PAGE_COPY[name]) return;
  currentControlPage = name;
  document.querySelectorAll('[data-control-tab]').forEach(button => {
    const active = button.dataset.controlTab === name;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('[data-control-page]').forEach(page => {
    page.classList.toggle('hidden', page.dataset.controlPage !== name);
  });
  document.getElementById('controlTitle').textContent = PAGE_COPY[name][0];
  document.getElementById('controlDescription').textContent = PAGE_COPY[name][1];
  if (name === 'settings') fillSettingsForm();
  else if (name === 'capabilities') refreshControlCatalog();
  else refreshControlSnapshot();
}

async function openControlCenter(page = 'overview') {
  controlOpen = true;
  controlCenter.classList.remove('hidden');
  cockpitWorkspace.classList.add('hidden');
  document.body.classList.add('control-mode');
  controlCenterButton.setAttribute('aria-expanded', 'true');
  controlCenterButton.classList.add('selected');
  controlCenterButton.querySelector('span:last-child').textContent = 'FECHAR';
  await api.layout.setMode('control-center');
  switchControlPage(page);
  await refreshControlSnapshot();
}

async function closeControlCenter() {
  controlOpen = false;
  controlCenter.classList.add('hidden');
  cockpitWorkspace.classList.remove('hidden');
  document.body.classList.remove('control-mode');
  controlCenterButton.setAttribute('aria-expanded', 'false');
  controlCenterButton.classList.remove('selected');
  controlCenterButton.querySelector('span:last-child').textContent = 'CONTROLE';
  await api.layout.setMode('cockpit');
}

async function fillSettingsForm() {
  await refreshBridge();
  const metadata = await api.settings.get();
  if (!metadata?.ok) return;
  controlMetadata = { ...controlMetadata, ...metadata };
  const settings = metadata.settings;
  document.getElementById('settingsStartBridge').checked = settings.startBridgeOnLaunch;
  document.getElementById('settingsPort').value = String(settings.preferredBridgePort);
  document.getElementById('settingsLayout').value = settings.defaultLayout;
  document.getElementById('settingsCompactChrome').checked = settings.compactChrome !== false;
  document.getElementById('settingsFramelessWindow').checked = settings.framelessWindow !== false;
  document.getElementById('settingsVisibleBaton').checked = settings.visibleBaton !== false;
  document.getElementById('settingsRefresh').value = String(settings.refreshIntervalMs);
  document.getElementById('settingsEventLimit').value = String(settings.eventLimit);
  document.getElementById('settingsInstance').textContent = metadata.instanceId || '—';
  document.getElementById('settingsProfile').textContent = metadata.agentProfile || '—';
  document.getElementById('settingsVersion').textContent = metadata.version || '—';
  document.getElementById('appVersion').textContent = `v${metadata.version || '0.7.0'}`;
  document.getElementById('settingsStatus').textContent = 'Preferências carregadas do perfil local.';
  configureAutoRefresh();
}

function readSettingsForm() {
  return {
    startBridgeOnLaunch: document.getElementById('settingsStartBridge').checked,
    preferredBridgePort: Number(document.getElementById('settingsPort').value),
    defaultLayout: document.getElementById('settingsLayout').value,
    compactChrome: document.getElementById('settingsCompactChrome').checked,
    framelessWindow: document.getElementById('settingsFramelessWindow').checked,
    visibleBaton: document.getElementById('settingsVisibleBaton').checked,
    lazyRestorePanes: controlMetadata.settings?.lazyRestorePanes !== false,
    refreshIntervalMs: Number(document.getElementById('settingsRefresh').value),
    eventLimit: Number(document.getElementById('settingsEventLimit').value),
  };
}

async function saveSettingsForm(event) {
  event.preventDefault();
  const status = document.getElementById('settingsStatus');
  status.className = '';
  status.textContent = 'Salvando preferências…';
  const result = await api.settings.save(readSettingsForm());
  if (!result?.ok) {
    status.className = 'error';
    status.textContent = `Configuração inválida: ${result?.error || 'erro ao salvar'}`;
    return;
  }
  controlMetadata.settings = result.settings;
  applyCompactChrome(result.settings.compactChrome);
  visibleBaton = result.settings.visibleBaton !== false;
  renderPaneGrid(paneList);
  configureAutoRefresh();
  const layoutRatio = { balanced: 0.5, leandro: 0.65, mestre: 0.35 }[result.settings.defaultLayout] ?? 0.5;
  setRatio(layoutRatio, false);
  selectPresetForRatio(layoutRatio);
  status.className = 'ok';
  status.textContent = 'Configurações salvas. Layout aplicado agora; inicialização e porta preferencial serão usadas na próxima abertura/ativação.'
    + (result.framelessRestartRequired
      ? ' A janela sem barra de título (frameless) só muda ao reiniciar o cockpit.'
      : '');
  setToast('Configurações do cockpit salvas.', 'ok');
  await refreshControlSnapshot();
}

async function navigatePane(paneId) {
  const address = cockpitWorkspace.querySelector(`[data-address-for="${paneId}"]`);
  const value = String(address?.value || '').trim();
  if (!value) return;
  const result = await api.browser.navigate(paneId, value);
  if (!result?.ok) setToast(result?.error || 'Endereço ou pesquisa inválidos.', 'error');
}

async function addPaneFromToolbar() {
  if (paneList.length >= maxPanes) return setToast(`Limite de ${maxPanes} painéis atingido.`, 'error');
  const provider = addChatProvider.value || 'web';
  const selectedProfile = addChatProfile.value;
  const isolated = selectedProfile === 'new';
  const payload = { provider, isolated };
  if (!isolated && selectedProfile && selectedProfile !== 'new') {
    payload.profileId = selectedProfile;
  }
  const result = await api.browser.createPane(payload);
  if (!result?.ok) return setToast(`Não foi possível criar o painel: ${result?.error || 'falha desconhecida'}`, 'error');
  renderPaneGrid(result.states || [], result.stage || null);
  for (const pane of result.states || []) if (pane.available) renderState(pane.id, pane, false);
  setToast(`Novo painel ${result.pane?.label || result.pane?.id || ''} criado.`, 'ok');
}

addChatButton.addEventListener('click', addPaneFromToolbar);
addChatProvider.addEventListener('change', () => renderPaneGrid(paneList));

document.querySelectorAll('[data-stage-mode]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const result = await api.layout.setStageMode(btn.dataset.stageMode);
    if (result?.ok) renderPaneGrid(result.states || paneList, result.stage || null);
  });
});

cockpitWorkspace.addEventListener('click', async event => {
  const menuButton = event.target.closest('[data-menu-pane]');
  if (menuButton) {
    const shell = menuButton.closest('[data-pane-shell]');
    const opening = shell && !shell.classList.contains('menu-open');
    cockpitWorkspace.querySelectorAll('.pane-shell.menu-open').forEach(item => item.classList.remove('menu-open'));
    if (opening) {
      shell.classList.add('menu-open');
      shell.querySelector('[data-address-for]')?.select?.();
    }
    return;
  }
  const zoomButton = event.target.closest('[data-zoom-pane]');
  if (zoomButton) {
    await api.browser.zoomPane(zoomButton.dataset.zoomPane, zoomButton.dataset.zoomAction);
    return;
  }
  const takeoverPaneButton = event.target.closest('[data-takeover-pane]');
  if (takeoverPaneButton) {
    try {
      const state = await api.bridge.takeover();
      await refreshBridge();
      setToast(state.paused ? 'Controle assumido por você. O agente está pausado até você devolver.' : 'Controle devolvido ao agente.', 'ok');
    } catch { setToast('Não foi possível alternar o controle.', 'error'); }
    return;
  }
  const suspendButton = event.target.closest('[data-suspend-pane]');
  if (suspendButton) {
    event.stopPropagation();
    const result = await api.browser.suspendPane(suspendButton.dataset.suspendPane);
    if (!result?.ok) return setToast(result?.error || 'Não foi possível suspender o painel.', 'error');
    renderPaneGrid(result.states || [], result.stage || null);
    setToast('Painel suspenso; memória liberada, login preservado.', 'ok');
    return;
  }
  const closeButton = event.target.closest('[data-close-pane]');
  if (closeButton) {
    event.stopPropagation();
    const result = await api.browser.closePane(closeButton.dataset.closePane);
    if (!result?.ok) return setToast(result?.error || 'Não foi possível fechar o painel.', 'error');
    delete states[result.paneId];
    renderPaneGrid(result.states || [], result.stage || null);
    setToast('Painel fechado; logins persistentes preservados.', 'ok');
    return;
  }
  const pinButton = event.target.closest('[data-pin-pane]');
  if (pinButton) {
    const result = await api.browser.pinPane(pinButton.dataset.pinPane);
    if (result?.ok) renderPaneGrid(result.states || paneList, result.stage || null);
    return;
  }
  const maximizeButton = event.target.closest('[data-maximize-pane]');
  if (maximizeButton) {
    const result = await api.browser.maximizePane(maximizeButton.dataset.maximizePane);
    if (result?.ok) renderPaneGrid(result.states || paneList, result.stage || null);
    return;
  }
  const focusTab = event.target.closest('[data-focus-pane]');
  if (focusTab) {
    const result = await api.browser.focusPane(focusTab.dataset.focusPane);
    if (result?.ok) renderPaneGrid(result.states || paneList, result.stage || null);
    return;
  }
  const goButton = event.target.closest('[data-go-for]');
  if (goButton) return navigatePane(goButton.dataset.goFor);
  const externalButton = event.target.closest('[data-external]');
  if (externalButton) {
    const result = await api.browser.openExternal(externalButton.dataset.external);
    if (!result?.ok) setToast('Não foi possível abrir o navegador externo.', 'error');
    return;
  }
  const actionButton = event.target.closest('[data-pane][data-action]');
  if (actionButton) {
    const result = await api.browser.action(actionButton.dataset.pane, actionButton.dataset.action);
    if (!result?.ok && result?.error) setToast(result.error, 'error');
  }
});

cockpitWorkspace.addEventListener('keydown', event => {
  const address = event.target.closest('[data-address-for]');
  if (address && event.key === 'Enter') navigatePane(address.dataset.addressFor);
});

document.getElementById('agentChips')?.addEventListener('click', event => {
  const chip = event.target.closest('[data-focus-pane]');
  if (chip) focusPaneById(chip.dataset.focusPane);
});

bridgeButton.addEventListener('click', async () => {
  try {
    const state = await api.bridge.toggle();
    await refreshBridge();
    setToast(state.enabled ? 'Agent Bridge ativada apenas em 127.0.0.1.' : 'Agent Bridge desativada.', state.enabled ? 'ok' : '');
    scheduleSnapshotRefresh();
  } catch (error) {
    setToast(`Falha ao alternar bridge: ${error.message}`, 'error');
  }
});

copyTokenButton.addEventListener('click', async () => {
  const result = await api.bridge.copyToken();
  setToast(result?.ok ? 'Token efêmero copiado.' : 'Bridge não está ativa.', result?.ok ? 'ok' : 'error');
});

api.browser.onState(payload => {
  if (payload.pane === 'window') { applyWindowState(payload); return; }
  if (payload.pane === 'zoom') {
    setToast(`Zoom do painel: ${Math.round((payload.zoomFactor || 1) * 100)}%`, 'ok');
    return;
  }
  if (payload.pane === 'shortcut') {
    if (payload.shortcut === 'palette') {
      if (paletteOpen) closePalette(); else openPalette();
    } else if (String(payload.shortcut || '').startsWith('pane-')) {
      const ids = chipOrder(stagePaneOrder);
      const id = ids[Number(String(payload.shortcut).slice(5)) - 1];
      if (id) focusPaneById(id);
    }
    return;
  }
  if (payload.pane === 'layout') {
    if (Number.isFinite(payload.splitRatio)) ratio = Math.min(0.72, Math.max(0.28, payload.splitRatio));
    if (Array.isArray(payload.panes)) {
      renderPaneGrid(payload.panes, payload);
    } else {
      applyPaneGridLayout();
    }
    return;
  }
  if (payload.pane) renderState(payload.pane, payload);
});

api.bridge.onEvent(event => {
  if (event.message) activity.textContent = event.message;
  if (event.level === 'error') setToast(event.message, 'error');
  scheduleSnapshotRefresh();
});

controlCenterButton.addEventListener('click', () => {
  if (controlOpen) closeControlCenter();
  else openControlCenter('overview');
});
document.getElementById('closeControlCenter').addEventListener('click', closeControlCenter);
document.getElementById('refreshControlButton').addEventListener('click', refreshControlSnapshot);
document.querySelectorAll('[data-control-tab]').forEach(button => {
  button.addEventListener('click', () => switchControlPage(button.dataset.controlTab));
});
document.querySelectorAll('[data-open-tab]').forEach(button => {
  button.addEventListener('click', () => switchControlPage(button.dataset.openTab));
});
// Display sanitized discovery data using text nodes only, never HTML injection.
async function refreshControlCatalog() {
  const status=document.getElementById('catalogStatus');
  const target=document.getElementById('catalogList');
  status.textContent='Consultando mecanismos locais…';
  try {
    const result=await api.discovery.getCatalog();
    if (!result?.ok || !result?.catalog) throw new Error('catalog_unavailable');
    const catalog=result.catalog;
    document.getElementById('catalogCount').textContent=
      String(catalog.counts.uiControls + catalog.counts.ipcChannels + catalog.counts.bridgeRoutes);
    status.textContent=`${catalog.counts.uiControls} controles · ${catalog.counts.ipcChannels} IPC · ${catalog.counts.bridgeRoutes} rotas HTTP`;
    const records=[
      ...catalog.uiControls.map(c=>[c.id, `${c.action} · ${c.channel || 'ação local'} · ${c.risk}`]),
      ...catalog.ipcChannels.map(c=>[c.channel, `IPC · ${c.authorization} · ${c.risk}`]),
      ...catalog.bridgeRoutes.map(c=>[`${c.method} ${c.path}`, `Bridge · ${c.effect} · ${c.authorization}`]),
    ];
    const fragment=document.createDocumentFragment();
    for (const [name,description] of records) {
      const row=document.createElement('div');row.className='status-row';
      const title=document.createElement('span');title.className='status-label';title.textContent=name;
      const details=document.createElement('span');details.className='status-value';details.textContent=description;
      row.append(title,details);fragment.appendChild(row);
    }
    target.replaceChildren(fragment);
  } catch(error) {status.textContent='Descoberta indisponível: '+String(error?.message || error);}
}

document.getElementById('catalogRefresh').addEventListener('click', refreshControlCatalog);
document.getElementById('catalogCopy').addEventListener('click',async()=>{
  const result=await api.discovery.copyCatalog();
  setToast(result?.ok ? 'Catálogo sem credenciais copiado.' : 'Não foi possível copiar catálogo.',result?.ok ? 'ok' : 'error');
});

document.getElementById('settingsForm').addEventListener('submit', saveSettingsForm);
document.getElementById('settingsAutomationToggle').addEventListener('click', async () => {
  const button = document.getElementById('settingsAutomationToggle');
  button.disabled = true;
  try {
    const state = await api.bridge.pause();
    await refreshBridge();
    setToast(state.paused ? 'Novas ações pausadas.' : 'Automação retomada.', 'ok');
    await refreshControlSnapshot();
  } catch {
    setToast('Não foi possível alterar o estado da automação.', 'error');
    button.disabled = false;
  }
});
document.getElementById('takeoverButton').addEventListener('click', async () => {
  try {
    const state = await api.bridge.takeover();
    await refreshBridge();
    setToast(
      state.paused
        ? 'Controle assumido por você. O agente está pausado até você devolver.'
        : 'Controle devolvido ao agente.',
      'ok',
    );
    scheduleSnapshotRefresh();
  } catch { setToast('Não foi possível alternar o controle.', 'error'); }
});
document.getElementById('pauseBridgeButton').addEventListener('click', async () => {
  try {
    const state = await api.bridge.pause();
    await refreshBridge();
    setToast(state.paused ? 'Novas ações pausadas. A ação em curso pode terminar.' : 'Automação retomada.');
    scheduleSnapshotRefresh();
  } catch { setToast('Não foi possível pausar a automação.', 'error'); }
});

// --- Command palette (Ctrl+K): native pane views cover renderer overlays,
// so opening the palette hides them via layout mode and closing restores.
function paletteCandidates(query) {
  const q = String(query || '').trim().toLowerCase();
  const byId = new Map(paneList.map(p => [p.id, p]));
  const paneItems = chipOrder(stagePaneOrder).map((id, index) => {
    const pane = byId.get(id);
    return {
      label: `${index + 1} · ${pane.label || id}${pane.suspended ? ' ⏸ suspenso' : ''}`,
      hint: `perfil ${pane.profileId || '?'}`,
      run: () => focusPaneById(id),
    };
  });
  const actions = [
    { label: 'Grade 1× (foco)', hint: 'palco', run: async () => { const r = await api.layout.setStageMode('1x'); if (r?.ok) renderPaneGrid(r.states || paneList, r.stage || null); } },
    { label: 'Grade 2×', hint: 'palco', run: async () => { const r = await api.layout.setStageMode('2x'); if (r?.ok) renderPaneGrid(r.states || paneList, r.stage || null); } },
    { label: 'Grade 2×2', hint: 'palco', run: async () => { const r = await api.layout.setStageMode('2x2'); if (r?.ok) renderPaneGrid(r.states || paneList, r.stage || null); } },
    { label: 'Grade 3×2', hint: 'palco', run: async () => { const r = await api.layout.setStageMode('3x2'); if (r?.ok) renderPaneGrid(r.states || paneList, r.stage || null); } },
    { label: 'Grade 3×3', hint: 'palco', run: async () => { const r = await api.layout.setStageMode('3x3'); if (r?.ok) renderPaneGrid(r.states || paneList, r.stage || null); } },
    { label: 'Assumir / devolver controle', hint: 'bridge', run: () => document.getElementById('takeoverButton').click() },
    { label: 'Pausar / retomar automação', hint: 'bridge', run: () => document.getElementById('pauseBridgeButton').click() },
    { label: 'Novo painel', hint: 'palco', run: () => addPaneFromToolbar() },
    { label: 'Controle e configurações', hint: 'cockpit', run: () => openControlCenter('overview') },
  ];
  return [...paneItems, ...actions].filter(item => !q || item.label.toLowerCase().includes(q));
}

function renderPalette() {
  const input = document.getElementById('paletteInput');
  paletteItems = paletteCandidates(input.value);
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
  const list = document.getElementById('paletteList');
  list.replaceChildren(...paletteItems.map((item, index) => {
    const row = element('button', `palette-item ${index === paletteIndex ? 'active' : ''}`);
    row.type = 'button';
    row.append(element('span', 'palette-item-label', item.label), element('span', 'palette-item-hint', item.hint));
    row.addEventListener('click', async () => { await closePalette(); await item.run(); });
    return row;
  }));
}

async function openPalette() {
  if (paletteOpen || controlOpen) return;
  paletteOpen = true;
  paletteIndex = 0;
  document.getElementById('commandPalette').classList.remove('hidden');
  await api.layout.setMode('control-center');
  const input = document.getElementById('paletteInput');
  input.value = '';
  renderPalette();
  input.focus();
}

async function closePalette() {
  if (!paletteOpen) return;
  paletteOpen = false;
  document.getElementById('commandPalette').classList.add('hidden');
  if (!controlOpen) await api.layout.setMode('cockpit');
}

document.getElementById('paletteButton')?.addEventListener('click', openPalette);
document.getElementById('paletteInput')?.addEventListener('input', () => { paletteIndex = 0; renderPalette(); });
document.getElementById('commandPalette')?.addEventListener('click', event => {
  if (event.target.id === 'commandPalette') closePalette();
});

document.getElementById('windowMinimize')?.addEventListener('click', () => api.window.minimize());
document.getElementById('windowMaximize')?.addEventListener('click', async () => {
  applyWindowState(await api.window.maximizeToggle());
});
document.getElementById('windowClose')?.addEventListener('click', () => api.window.close());

// Pinned/stage divider: same 8px gap, adjusts the split ratio.
(() => {
  const handle = document.getElementById('pinnedDivider');
  if (!handle) return;
  handle.addEventListener('dblclick', event => { event.preventDefault(); setRatio(0.36); });
  handle.addEventListener('pointerdown', event => {
    event.preventDefault();
    const startX = event.clientX;
    const startRatio = ratio;
    const inner = Math.max(1, cockpitWorkspace.clientWidth - GRID_GAP);
    handle.setPointerCapture(event.pointerId);
    handle.classList.add('dragging');
    let queued = false;
    const move = moveEvent => {
      setRatio(startRatio + (moveEvent.clientX - startX) / inner, false);
      if (!queued) {
        queued = true;
        requestAnimationFrame(() => { queued = false; api.layout.setSplit(ratio); });
      }
    };
    const up = () => {
      api.layout.setSplit(ratio);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      handle.classList.remove('dragging');
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
})();

window.addEventListener('resize', () => applyPaneGridLayout());

window.addEventListener('keydown', async event => {
  if ((event.ctrlKey || event.metaKey) && ['+', '=', '-', '_', '0'].includes(event.key)) {
    const shell = document.activeElement?.closest?.('[data-pane-shell]');
    const paneId = shell?.dataset?.paneShell || visibleStageIds[0] || pinnedPaneId;
    if (paneId) {
      event.preventDefault();
      const action = event.key === '0' ? 'reset' : (event.key === '-' || event.key === '_') ? 'out' : 'in';
      await api.browser.zoomPane(paneId, action);
      return;
    }
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (paletteOpen) await closePalette(); else await openPalette();
    return;
  }
  if (paletteOpen) {
    if (event.key === 'Escape') { await closePalette(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      paletteIndex = Math.max(0, Math.min(paletteItems.length - 1,
        paletteIndex + (event.key === 'ArrowDown' ? 1 : -1)));
      renderPalette();
      return;
    }
    if (event.key === 'Enter' && paletteItems[paletteIndex]) {
      const item = paletteItems[paletteIndex];
      await closePalette();
      await item.run();
    }
    return;
  }
  if (event.key === 'Escape' && controlOpen) { closeControlCenter(); return; }
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '')
    || document.activeElement?.isContentEditable;
  if (!typing && !event.ctrlKey && !event.metaKey && !event.altKey && /^[1-9]$/.test(event.key)) {
    const ids = chipOrder(stagePaneOrder);
    const id = ids[Number(event.key) - 1];
    if (id) focusPaneById(id);
  }
});

(async () => {
  const initial = await api.browser.getStates();
  ratio = Math.min(0.72, Math.max(0.28, Number(initial.splitRatio) || 0.36));
  const panes = Array.isArray(initial.panes) && initial.panes.length
    ? initial.panes
    : [
      { id: 'chat', pane: 'chat', provider: 'chatgpt', profileId: 'chat-main', label: 'ChatGPT · principal', ...initial.chat },
      { id: 'workspace', pane: 'workspace', provider: 'gemini', profileId: 'gemini-main', label: 'Gemini · workspace', ...initial.workspace },
    ];
  renderPaneGrid(panes, initial);
  for (const pane of panes) renderState(pane.id || pane.pane, pane, false);
  const metadata = await api.settings.get();
  if (metadata?.ok) {
    controlMetadata = { ...controlMetadata, ...metadata };
    document.getElementById('appVersion').textContent = `v${metadata.version || '0.7.0'}`;
  }
  configureAutoRefresh();
  await refreshBridge();
})();
