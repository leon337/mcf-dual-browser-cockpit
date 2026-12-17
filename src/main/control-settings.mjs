export const CONTROL_SETTINGS_SCHEMA = 'mcf-cockpit-control-settings/v1';

export const DEFAULT_CONTROL_SETTINGS = Object.freeze({
  startBridgeOnLaunch: true,
  preferredBridgePort: 47831,
  defaultLayout: 'balanced',
  refreshIntervalMs: 3000,
  eventLimit: 50,
  // Boot leve (#603): restore only core+pinned+visible panes live;
  // the rest restore suspended and recreate on focus.
  lazyRestorePanes: true,
  // Redesign compacto aprovado: barra unica ultrafina + faixa de titulo
  // fina por painel (chrome ~176px -> ~64px). Desligar volta ao classico.
  compactChrome: true,
  // Janela frameless (etapa 2): sem barra de titulo do sistema; botoes
  // minimizar/maximizar/fechar integrados na barra fina. Mudar exige
  // reiniciar o cockpit (frame e definido na criacao da janela).
  framelessWindow: true,
  // Bastao visivel (#614): badge no chip do agente detentor + tooltip com
  // revisor/aprovador. Desligar esconde o badge; o estado/API continuam.
  visibleBaton: true,
});

const LAYOUTS = new Set(['balanced', 'leandro', 'mestre']);
const REFRESH_INTERVALS = new Set([2000, 3000, 5000, 10000]);
const EVENT_LIMITS = new Set([25, 50, 100]);

export function normalizeControlSettings(input = {}) {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    startBridgeOnLaunch: typeof value.startBridgeOnLaunch === 'boolean'
      ? value.startBridgeOnLaunch
      : DEFAULT_CONTROL_SETTINGS.startBridgeOnLaunch,
    preferredBridgePort: Number.isInteger(value.preferredBridgePort)
        && value.preferredBridgePort >= 1024
        && value.preferredBridgePort <= 65535
      ? value.preferredBridgePort
      : DEFAULT_CONTROL_SETTINGS.preferredBridgePort,
    defaultLayout: LAYOUTS.has(value.defaultLayout)
      ? value.defaultLayout
      : DEFAULT_CONTROL_SETTINGS.defaultLayout,
    refreshIntervalMs: REFRESH_INTERVALS.has(value.refreshIntervalMs)
      ? value.refreshIntervalMs
      : DEFAULT_CONTROL_SETTINGS.refreshIntervalMs,
    eventLimit: EVENT_LIMITS.has(value.eventLimit)
      ? value.eventLimit
      : DEFAULT_CONTROL_SETTINGS.eventLimit,
    lazyRestorePanes: typeof value.lazyRestorePanes === 'boolean'
      ? value.lazyRestorePanes
      : DEFAULT_CONTROL_SETTINGS.lazyRestorePanes,
    compactChrome: typeof value.compactChrome === 'boolean'
      ? value.compactChrome
      : DEFAULT_CONTROL_SETTINGS.compactChrome,
    framelessWindow: typeof value.framelessWindow === 'boolean'
      ? value.framelessWindow
      : DEFAULT_CONTROL_SETTINGS.framelessWindow,
    visibleBaton: typeof value.visibleBaton === 'boolean'
      ? value.visibleBaton
      : DEFAULT_CONTROL_SETTINGS.visibleBaton,
  };
}

export function validateControlSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'settings_object_required' };
  }
  if (typeof input.startBridgeOnLaunch !== 'boolean') {
    return { ok: false, error: 'startBridgeOnLaunch_must_be_boolean' };
  }
  if (!Number.isInteger(input.preferredBridgePort)
      || input.preferredBridgePort < 1024
      || input.preferredBridgePort > 65535) {
    return { ok: false, error: 'preferredBridgePort_out_of_range' };
  }
  if (!LAYOUTS.has(input.defaultLayout)) {
    return { ok: false, error: 'defaultLayout_invalid' };
  }
  if (!REFRESH_INTERVALS.has(input.refreshIntervalMs)) {
    return { ok: false, error: 'refreshIntervalMs_invalid' };
  }
  if (!EVENT_LIMITS.has(input.eventLimit)) {
    return { ok: false, error: 'eventLimit_invalid' };
  }
  if (input.lazyRestorePanes !== undefined && typeof input.lazyRestorePanes !== 'boolean') {
    return { ok: false, error: 'lazyRestorePanes_must_be_boolean' };
  }
  if (input.compactChrome !== undefined && typeof input.compactChrome !== 'boolean') {
    return { ok: false, error: 'compactChrome_must_be_boolean' };
  }
  if (input.framelessWindow !== undefined && typeof input.framelessWindow !== 'boolean') {
    return { ok: false, error: 'framelessWindow_must_be_boolean' };
  }
  if (input.visibleBaton !== undefined && typeof input.visibleBaton !== 'boolean') {
    return { ok: false, error: 'visibleBaton_must_be_boolean' };
  }
  return { ok: true, settings: normalizeControlSettings(input) };
}
