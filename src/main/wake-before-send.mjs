/**
 * Wake-before-send (#614).
 *
 * Relato do Leandro (2026-12-17): um chat Muse parado ha muito tempo fica
 * "dormindo". Preencher o composer e enviar direto deixa a mensagem
 * "sempre enviando" e nunca conclui; clicar dentro da area, aguardar
 * ~3 segundos e so entao enviar acorda o agente e a mensagem sai.
 *
 * Estrategia (sem trazer o painel ao palco e sem roubar foco da GUI):
 * 1. Sondar o composer. Painel "quente" (atividade confirmada do bridge
 *    neste painel dentro de warmWindowMs) com composer focado e editavel
 *    ja esta acordado: nao clica e nao atrasa.
 * 2. Nos demais casos, um clique sintetico de foco no composer via
 *    webContents.sendInputEvent (input entregue direto ao webContents do
 *    painel oculto; nao e hit-test na janela nem foco do SO), com
 *    fallback para foco/clique DOM quando sendInputEvent nao existe.
 * 3. Aguardar prontidao observavel, com teto de timeoutMs (~3s):
 *    - duro: composer presente e editavel;
 *    - macio: composer focado, sem estado "enviando" previo (painel
 *      frio) e DOM quieto apos a atividade de acordar.
 *    Painel quente so precisa de foco+editavel apos warmMinDwellMs.
 *    P0 #629: wake degradado em painel frio/oculto NAO envia: retorna
 *    erro retrySafe antes de preencher. priorSending bloqueia de fato
 *    (inclusive painel quente): mensagem anterior ainda enviando nunca
 *    recebe uma segunda por cima.
 *    Painel frio acorda mais cedo apenas com sinal forte (rajada de
 *    mutacoes DOM pos-clique seguida de quietude >= quietMs e pelo
 *    menos coldMinDwellMs); sem esse sinal, espera coldFullDwellMs,
 *    que reproduz os ~3s observados pelo Leandro sem virar sleep cego
 *    maior que o teto.
 * 4. Painel "Inativo" (#50): document.hasFocus()===false e inativo,
 *    mesmo com composerFocused=true. Painel quente inativo NAO pula o
 *    wake; o clique do bridge chama wc.focus() (foco do webContents,
 *    sem palco e sem mainWindow.focus()) antes do clique sintetico.
 *    Prontidao exige documento nao-inativo; inativo persistente apos o
 *    clique aborta antes de preencher com chat_wake_inactive retrySafe
 *    (nada digitado, sem duplicacao). visibility=hidden sozinho nao e
 *    inativo: painel em background e oculto por desenho.
 * 5. Timeout duro (sem composer/editavel): aborta ANTES de preencher,
 *    erro recuperavel e retrySafe, nada foi digitado nem enviado, logo
 *    nao ha risco de duplicar. Timeout macio (duro ok, foco/quietude
 *    nao confirmados): prossegue uma unica vez com degraded=true, para
 *    nao criar um novo modo de falha em provedores cujo foco nao e
 *    observavel em painel oculto; a confirmacao pos-envio e a
 *    reconciliacao existentes continuam valendo e nunca reenviam cego.
 *
 * A sonda e o clique sao injetados para teste unitario com relogio falso.
 * Nenhum texto de mensagem atravessa este modulo.
 */

export const WAKE_DEFAULTS = Object.freeze({
  timeoutMs: 3000,
  pollMs: 150,
  warmWindowMs: 60000,
  warmMinDwellMs: 200,
  coldMinDwellMs: 1500,
  coldFullDwellMs: 2700,
  quietMs: 600,
});

function normalizeConfig(config = {}) {
  const merged = { ...WAKE_DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
  const num = (value, fallback, min) => (Number.isFinite(Number(value))
    ? Math.max(min, Number(value))
    : fallback);
  const timeoutMs = num(merged.timeoutMs, WAKE_DEFAULTS.timeoutMs, 0);
  return {
    timeoutMs,
    pollMs: num(merged.pollMs, WAKE_DEFAULTS.pollMs, 1),
    warmWindowMs: num(merged.warmWindowMs, WAKE_DEFAULTS.warmWindowMs, 0),
    warmMinDwellMs: Math.min(timeoutMs, num(merged.warmMinDwellMs, WAKE_DEFAULTS.warmMinDwellMs, 0)),
    coldMinDwellMs: Math.min(timeoutMs, num(merged.coldMinDwellMs, WAKE_DEFAULTS.coldMinDwellMs, 0)),
    coldFullDwellMs: Math.min(timeoutMs, num(merged.coldFullDwellMs, WAKE_DEFAULTS.coldFullDwellMs, 0)),
    quietMs: num(merged.quietMs, WAKE_DEFAULTS.quietMs, 0),
  };
}

/**
 * Classifica uma leitura da sonda de wake. `known=false` quando a sonda
 * nao devolveu o contrato esperado (ex.: mock antigo ou pagina que nao
 * executou o probe): nesse caso o wake e pulado de forma degradada, sem
 * atraso, em vez de inventar um bloqueio novo no caminho de envio.
 */
export function classifyWakeProbe(probe) {
  if (!probe || typeof probe !== 'object' || typeof probe.composerPresent !== 'boolean') {
    return {
      known: false,
      hardReady: false,
      focused: false,
      editable: false,
      priorSending: false,
      generationActive: false,
      documentHasFocus: null,
      inactive: false,
    };
  }
  const editable = probe.composerPresent === true && probe.composerEditable === true;
  return {
    known: true,
    hardReady: editable,
    focused: probe.composerFocused === true,
    editable,
    priorSending: probe.priorSending === true,
    generationActive: probe.generationActive === true,
    documentHasFocus: typeof probe.documentHasFocus === 'boolean'
      ? probe.documentHasFocus : null,
    // #50: so o false explicito e inativo; null/ausente (sonda antiga)
    // nao inventa bloqueio novo.
    inactive: probe.documentHasFocus === false,
  };
}

function summarizeProbe(probe, classification) {
  if (!classification.known) return null;
  return {
    composerPresent: probe.composerPresent === true,
    composerEditable: probe.composerEditable === true,
    composerFocused: classification.focused,
    priorSending: classification.priorSending,
    generationActive: classification.generationActive,
    documentHasFocus: classification.documentHasFocus,
    inactive: classification.inactive,
    visibility: typeof probe.visibility === 'string' ? probe.visibility : null,
    mutations: Number.isFinite(Number(probe.mutations)) ? Number(probe.mutations) : null,
    msSinceLastMutation: Number.isFinite(Number(probe.msSinceLastMutation))
      ? Number(probe.msSinceLastMutation)
      : null,
  };
}

/**
 * Executa o passo de acordar.
 *
 * @param {object} deps
 * @param {(mode: 'reset'|'poll'|'cleanup') => Promise<object>} deps.probe
 * @param {(probe: object|null) => Promise<{method: string}|void>} deps.click
 * @param {number|null} [deps.lastActivityAt] ultima atividade confirmada
 *   do bridge neste painel (ms epoch), para detectar painel ja acordado.
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @param {object} [deps.config] sobrescritas de WAKE_DEFAULTS.
 * @returns {Promise<object>} resultado sem texto de mensagem; `ok:false`
 *   somente no timeout duro, sempre antes de preencher/enviar.
 */
export async function wakeBeforeSend({
  probe,
  click,
  lastActivityAt = null,
  now = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  config = {},
} = {}) {
  const cfg = normalizeConfig(config);
  const startedAt = now();
  let polls = 0;
  let clicked = false;
  let clickMethod = null;
  let documentFocusAttempted = false;
  let lastProbe = null;
  let lastClass = classifyWakeProbe(null);

  const finish = (fields) => ({
    clicked,
    clickMethod,
    documentFocusAttempted,
    polls,
    waitedMs: Math.max(0, now() - startedAt),
    timeoutMs: cfg.timeoutMs,
    lastProbe: summarizeProbe(lastProbe, lastClass),
    ...fields,
  });

  const readProbe = async (mode) => {
    polls += 1;
    lastProbe = await probe(mode);
    lastClass = classifyWakeProbe(lastProbe);
    return lastClass;
  };

  try {
    const warm = Number.isFinite(Number(lastActivityAt))
      && startedAt - Number(lastActivityAt) <= cfg.warmWindowMs
      && startedAt - Number(lastActivityAt) >= 0;
    // P0 #629: degradado so e tolerado em painel quente (atividade
    // confirmada recente). Frio/oculto degradado = erro retrySafe,
    // antes de preencher/enviar: nada digitado, sem risco de duplicar.
    const degradedOutcome = (fields) => (warm
      ? finish({ ok: true, degraded: true, warm, ...fields })
      : finish({
        ok: false, degraded: true, warm, retrySafe: true, resent: false,
        error: 'chat_wake_degraded', ...fields,
      }));

    let initial;
    try {
      initial = await readProbe('reset');
    } catch (error) {
      return degradedOutcome({
        skipped: true,
        reason: 'wake_probe_failed',
        detail: String(error?.message || error),
      });
    }

    if (!initial.known) {
      return degradedOutcome({
        skipped: true,
        reason: 'wake_probe_shape_unknown',
      });
    }

    // Ja acordado e recem-usado: composer focado e editavel. O estado
    // "enviando" da bolha anterior pode atrasar em relacao a confirmacao
    // do bridge, por isso ele nao bloqueia o painel quente.
    if (warm && initial.hardReady && initial.focused && !initial.priorSending
      && !initial.inactive) {
      return finish({
        ok: true,
        skipped: true,
        degraded: false,
        warm: true,
        reason: 'already_awake_warm',
      });
    }

    try {
      const clickResult = await click(lastProbe);
      clicked = true;
      clickMethod = typeof clickResult?.method === 'string' ? clickResult.method : 'unknown';
      documentFocusAttempted = clickResult?.documentFocusAttempted === true;
    } catch (error) {
      // Clique falhou: o foco DOM do passo de preparo existente ainda
      // acontece; seguir sondando e marcar degradado no resultado.
      clicked = false;
      clickMethod = 'failed';
      lastProbe = { ...lastProbe, clickError: String(error?.message || error) };
    }
    const clickAt = now();

    while (true) {
      let current;
      try {
        current = await readProbe('poll');
      } catch {
        current = lastClass;
      }
      const elapsed = Math.max(0, now() - clickAt);
      const mutations = Number(lastProbe?.mutations);
      const msSinceLastMutation = Number(lastProbe?.msSinceLastMutation);
      const mutationBurst = Number.isFinite(mutations) && mutations > 0;
      const quiet = Number.isFinite(msSinceLastMutation)
        && msSinceLastMutation >= cfg.quietMs;

      let ready = false;
      if (current.hardReady && current.focused && !current.priorSending
        && !current.inactive) {
        if (warm) {
          ready = elapsed >= cfg.warmMinDwellMs;
        } else {
          ready = (mutationBurst && quiet && elapsed >= cfg.coldMinDwellMs)
            || elapsed >= cfg.coldFullDwellMs;
        }
      }
      if (ready) {
        const clickDegraded = clickMethod === 'failed' || clickMethod === 'none';
        if (clickDegraded && !warm) {
          return finish({
            ok: false, skipped: false, degraded: true, warm,
            retrySafe: true, resent: false, error: 'chat_wake_degraded',
            reason: 'wake_click_failed_cold_pane',
          });
        }
        return finish({
          ok: true,
          skipped: false,
          degraded: clickDegraded,
          warm,
          reason: warm
            ? 'warm_refocused'
            : (mutationBurst && quiet && elapsed < cfg.coldFullDwellMs
              ? 'cold_wake_activity_settled'
              : 'cold_wake_dwell_elapsed'),
        });
      }

      if (elapsed >= cfg.timeoutMs) break;
      await sleep(Math.min(cfg.pollMs, cfg.timeoutMs - elapsed));
    }

    if (lastClass.priorSending) {
      // P0 #629: mensagem anterior ainda enviando bloqueia de fato.
      // Nada foi preenchido/enviado; reconciliar a anterior primeiro.
      return finish({
        ok: false,
        skipped: false,
        degraded: true,
        timedOut: true,
        warm,
        error: 'prior_message_still_sending',
        retrySafe: true,
        resent: false,
        reason: 'prior_sending_blocks_send',
      });
    }
    if (lastClass.inactive) {
      // #50: inativo persistente (wc.focus + clique nao acordaram o
      // documento) nunca preenche, nem em painel quente: e exatamente
      // o estado que deixava a mensagem "Ainda enviando".
      return finish({
        ok: false,
        skipped: false,
        degraded: true,
        timedOut: true,
        warm,
        error: 'chat_wake_inactive',
        retrySafe: true,
        resent: false,
        reason: 'document_inactive_after_wake',
      });
    }
    if (lastClass.hardReady && warm) {
      // Timeout macio em painel quente: foco/quietude nao observaveis,
      // mas atividade confirmada recente sustenta o envio degradado.
      return finish({
        ok: true,
        skipped: false,
        degraded: true,
        timedOut: true,
        warm,
        reason: 'soft_readiness_timeout_proceed_once',
      });
    }
    if (lastClass.hardReady) {
      // P0 #629: frio/oculto sem prontidao observavel nao envia.
      return finish({
        ok: false,
        skipped: false,
        degraded: true,
        timedOut: true,
        warm,
        error: 'chat_wake_degraded',
        retrySafe: true,
        resent: false,
        reason: 'soft_readiness_timeout_cold_pane',
      });
    }

    // Timeout duro: nada foi preenchido nem enviado.
    return finish({
      ok: false,
      skipped: false,
      degraded: true,
      timedOut: true,
      warm,
      error: 'chat_wake_timeout',
      retrySafe: true,
      resent: false,
      reason: 'composer_not_ready_after_wake',
    });
  } finally {
    try { await probe('cleanup'); } catch { /* observador e descartavel */ }
  }
}
