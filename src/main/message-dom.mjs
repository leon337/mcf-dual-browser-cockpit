/**
 * DOM-only, read-only user-turn extraction. This function is serialized into
 * the page with .toString(), so keep it self-contained and free of imports.
 */
export function observeUserTurns(document, pane) {
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
  const nodes = pane === 'workspace'
    ? [...document.querySelectorAll('user-query-content')]
    : (() => {
        const modern = [...document.querySelectorAll('[data-user-message-bubble]')];
        if (modern.length) return modern;
        const legacy = [...document.querySelectorAll('[data-message-author-role="user"]')];
        if (legacy.length) return legacy;
        // Muse web panes mark the user's own bubble only by class.
        return [...document.querySelectorAll('.bg-chat-user-bubble')];
      })();
  const getText = node => {
    if (pane !== 'workspace') {
      return normalize(node?.innerText || node?.textContent)
        .replace(/\s+(mostrar mais|show more)$/i, '');
    }
    const raw = String(node?.querySelector?.('.query-content')?.innerText
      || node?.innerText || node?.textContent || '');
    // Gemini renders "Você disse <preview>\n\n<full prompt>" in the
    // same user-query-content; the last section contains the actual turn.
    const sections = raw.split(/\n\s*\n/).map(normalize).filter(Boolean);
    return sections.at(-1) || normalize(raw);
  };
  const turns = nodes.map(node => ({ node, text: getText(node) }))
    .filter(turn => turn.text.length > 0);
  const latest = turns.at(-1) || null;
  const text = latest?.text || '';
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const lastUserMessageId = latest?.node?.getAttribute?.('data-message-id')
    || latest?.node?.closest?.('[data-chatgpt-search-message-ids]')
      ?.getAttribute?.('data-chatgpt-search-message-ids')
    || null;
  return {
    userMessageCount: turns.length,
    // Recent user turns, oldest first: reconciliation must find the
    // expected bubble even when a later user turn (e.g. a permission
    // click like "Sempre permitir") superseded it as the latest (#639).
    userTexts: turns.slice(-20).map(turn => turn.text),
    lastUserMessageId,
    lastUserSignature: text ? text.length + ':' + (hash >>> 0).toString(16) : null,
    lastUserText: text,
  };
}

/**
 * Pure, conservative post-send check. Empty composer alone never proves
 * delivery. Repeated identical content without a new turn never passes.
 */
export function verifyUserTurnDelivery({
  pane, baseline, observation, expectedMessage, composerCleared, url,
} = {}) {
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
  const before = baseline || {};
  const now = observation || {};
  const expected = normalize(expectedMessage);
  const latest = normalize(now.lastUserText);
  const baselineUrl = String(before.url || '');
  const actualUrl = String(url || '');
  const gemini = pane === 'workspace';
  const extractId = (value) => {
    const id = value.match(/\/(?:app|c|thread)\/([^/?#]+)/)?.[1] || null;
    return id && id !== 'new' ? id : null;
  };
  const baseConversation = extractId(baselineUrl);
  const actualConversation = extractId(actualUrl);
  const conversationBindingPreserved = !baseConversation
    || actualConversation === baseConversation;
  const changedId = Boolean(now.lastUserMessageId)
    && now.lastUserMessageId !== (before.lastUserMessageId || null);
  const increasedCount = Number(now.userMessageCount || 0)
    > Number(before.userMessageCount || 0);
  const changedSignature = Boolean(now.lastUserSignature)
    && now.lastUserSignature !== (before.lastUserSignature || null);
  const newChatConversation = !gemini && !baseConversation
    && actualUrl !== baselineUrl && Boolean(actualConversation);
  // A changed signature counts on every pane: virtualized lists (Muse
  // web) keep the rendered bubble count constant when a message arrives,
  // and `sent` still requires the latest bubble to match the exact text,
  // so a repeated identical message without a new turn cannot pass.
  const conversationAdvanced = changedId || increasedCount
    || changedSignature || newChatConversation;
  // Muse web appends transient status ("Ainda enviando") and may render
  // markdown/truncation, so exact equality false-negatives a delivered
  // message and locks the pane in reconciliation. Short messages match
  // exactly only: with head === tail === expected, a substring check
  // confirms delivery when another turn merely quotes the text,
  // suppressing reconciliation for a message that never landed. Long
  // messages anchor head at the start and tail at the end of the latest
  // bubble, so a quote inside a different turn cannot pass while
  // markdown rendering differences in the middle still can.
  // Status transient appended by Muse web to the user bubble
  // ("Ainda enviando", "Entrega não confirmada Mensagem", ...). It is UI
  // chrome, not message text: strip it (repeatedly) before matching, or
  // a delivered long message false-negatives on the tail anchor and the
  // pane locks in reconciliation. Exact match is checked first below, so
  // a message that itself ends with these words still confirms.
  const statusSuffix = /\s+(?:ainda enviando|enviando(?:\.\.\.|…)?|sending(?:\.\.\.|…)?|entrega não confirmada|delivery not confirmed|mensagem não entregue|não entregue|not delivered|falha (?:ao|no) envi\w+|failed to send)(?:\s+mensagem)?$/i;
  let latestClean = latest;
  while (statusSuffix.test(latestClean)) latestClean = latestClean.replace(statusSuffix, '');
  // Muse web bubble innerText is prefixed with the speaker label
  // ("Você:\n\n<message>", proven live in the Carlos pane, #614 rodada 2):
  // UI chrome, not message text; without stripping, the head anchor of a
  // long message never matches and delivery false-negatives.
  latestClean = latestClean.replace(/^(?:você|voce|you):\s*/i, '');
  const head = expected.slice(0, 60);
  const tail = expected.length > 60 ? expected.slice(-60) : expected;
  const cleanTurn = value => {
    let clean = normalize(value);
    while (statusSuffix.test(clean)) clean = clean.replace(statusSuffix, '');
    return clean.replace(/^(?:você|voce|you):\s*/i, '');
  };
  const turnMatches = value => {
    const raw = normalize(value);
    const clean = cleanTurn(value);
    return Boolean(expected)
      && (raw === expected
        || clean === expected
        || (gemini && clean.endsWith(' ' + expected))
        || (expected.length > 60
          && clean.startsWith(head) && clean.endsWith(tail)));
  };
  // Only turns that appeared after the baseline can prove this send.
  // Checking just the latest turn locks reconciliation forever when
  // another user turn lands after the expected one (permission click,
  // manual follow-up): the bubble is in the DOM but never "latest".
  // Virtualized lists (count flat, signature changed) keep the
  // latest-only check, so a repeated identical old bubble cannot pass.
  const observedTexts = Array.isArray(now.userTexts) && now.userTexts.length
    ? now.userTexts.map(normalize).filter(Boolean) : [latest];
  const newTurnCount = Number(now.userMessageCount || 0)
    - Number(before.userMessageCount || 0);
  const candidateTurns = newTurnCount > 0
    ? observedTexts.slice(-newTurnCount) : [latest];
  const matchedTurn = candidateTurns.find(turnMatches) ?? null;
  const messageMatchesLastUserTurn = matchedTurn !== null;
  // P0 #629: tres estados distintos. domPresent = bolha otimista no DOM
  // (pode estar "Ainda enviando", nunca aceita). deliveryConfirmed exige
  // ausencia de status de envio/falha. accepted exige evidencia externa
  // (geracao, turno assistente ou ack) e nunca nasce desta funcao pura.
  const statusSource = matchedTurn ?? latest;
  const statusPresent = statusSource !== expected
    && statusSuffix.test(statusSource);
  const sendingStatus = statusPresent
    && /(?:ainda enviando|enviando|sending)/i.test(statusSource);
  const failedStatus = statusPresent && !sendingStatus;
  const domPresent = conversationAdvanced && messageMatchesLastUserTurn
    && conversationBindingPreserved;
  const deliveryConfirmed = Boolean(composerCleared) && domPresent
    && !statusPresent;
  const sent = deliveryConfirmed;
  return { sent, domPresent, deliveryConfirmed, accepted: false,
    sendingStatus, failedStatus, conversationAdvanced,
    messageMatchesLastUserTurn, conversationBindingPreserved };
}

/**
 * Read-only generation sample, serialized into page.
 * "Parar resposta" means generation is active; not a stop permission.
 */
export function sampleGenerationDOM(document) {
  const visible = el => {
    if (!el) return false;
    const rect = el.getBoundingClientRect?.();
    const style = getComputedStyle(el);
    return Boolean(rect && rect.width > 10 && rect.height > 10
      && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const buttons = [...document.querySelectorAll('button')];
  const stop = buttons.find(button => visible(button) &&
    /^(parar resposta|parar de responder|stop generating|stop responding|stop response)$/i
      .test(String(button.getAttribute('aria-label') || button.title || '').trim()));
  // Text is used only for a hash; never return it to the caller.
  const responseText = [...document.querySelectorAll('model-response, .model-response-text, .response-container')]
    .filter(visible).at(-1)?.innerText || '';
  const statusText = String(document.body?.innerText || '').slice(-300);
  const isThinking = /\bpensando(?:\.\.\.|…)/i.test(statusText);
  let hash = 2166136261;
  const relevant = String(responseText).slice(-16000) + '\n' + statusText;
  for (let i = 0; i < relevant.length; i += 1) {
    hash ^= relevant.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return {
    generationActive: Boolean(stop),
    stopLabel: stop?.getAttribute('aria-label') || null,
    thinkingVisible: isThinking,
    fingerprint: (hash >>> 0).toString(16),
    responseLength: responseText.length,
    url: location.href,
  };
}

/**
 * A threshold is advisory, never an automatic cancellation.
 * Samples from a different URL or a changed fingerprint reset the clock.
 */
export class GenerationStallTracker {
  constructor({ thresholdMs = 90000, clock = () => Date.now() } = {}) {
    this.thresholdMs = Math.max(1000, Number(thresholdMs) || 90000);
    this.clock = clock;
    this.states = new Map();
  }
  observe(pane, sample) {
    if (typeof pane !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(pane) || !sample?.url) {
      return { ok: false, error: 'invalid_generation_sample' };
    }
    const now = this.clock();
    const old = this.states.get(pane);
    const same = Boolean(old && old.url === sample.url
      && old.fingerprint === sample.fingerprint && sample.generationActive);
    const since = same ? old.since : now;
    if (sample.generationActive) this.states.set(pane, {
      since, url: sample.url, fingerprint: sample.fingerprint,
    });
    else this.states.delete(pane);
    const stableForMs = sample.generationActive ? Math.max(0, now - since) : 0;
    const suspectedStall = Boolean(sample.generationActive && sample.thinkingVisible
      && stableForMs >= this.thresholdMs);
    return {
      ok: true, pane, generationActive: Boolean(sample.generationActive),
      suspectedStall, stableForMs, thresholdMs: this.thresholdMs,
      fingerprint: sample.fingerprint, url: sample.url,
      // Observation is not proof of a frozen model.
      recovery: suspectedStall ? 'explicit_confirmation_required' : 'not_eligible',
    };
  }
  clear(pane) { this.states.delete(pane); }
}

/**
 * DOM-only, read-only turn extraction for ChatGPT panes. Supports the
 * legacy [data-message-author-role] DOM and the 2026 modern DOM, where
 * turns are [data-content-search-unit-key="...:user|assistant"] units
 * inside [data-turn-key] containers and no author-role attribute
 * exists. Serialized into the page with .toString(), so keep both
 * functions self-contained and free of imports; when serializing
 * observeTurns, serialize observeTurnNodes first in the same scope.
 * observeTurnNodes returns [{ role, text, messageId, turnKey, node,
 * turnNode }] in document order; node/turnNode are page-side only.
 */
export function observeTurnNodes(document) {
  const cleanText = (role, node) => {
    let text = String(node?.innerText || node?.textContent || '');
    if (role === 'assistant') {
      text = text.replace(/^\s*(chatgpt disse|chatgpt said)\s*:\s*/i, '');
    }
    if (role === 'user') {
      text = text.replace(/\s+(mostrar mais|show more)\s*$/i, '');
    }
    return text;
  };
  const legacy = [...document.querySelectorAll('[data-message-author-role]')];
  if (legacy.length) {
    return legacy.map(node => {
      const role = node.getAttribute('data-message-author-role');
      const turnNode = node.closest?.('section[data-testid^="conversation-turn-"]') || null;
      return {
        role,
        text: cleanText(role, node),
        messageId: node.getAttribute('data-message-id') || null,
        turnKey: turnNode?.getAttribute('data-testid') || null,
        node,
        turnNode,
      };
    }).filter(turn => turn.role === 'user' || turn.role === 'assistant');
  }
  const units = [...document.querySelectorAll('[data-content-search-unit-key]')];
  const seen = new Set();
  const turns = [];
  for (const node of units) {
    const key = String(node.getAttribute('data-content-search-unit-key') || '');
    const role = key.endsWith(':user') ? 'user'
      : key.endsWith(':assistant') ? 'assistant' : null;
    if (!role || seen.has(key)) continue;
    seen.add(key);
    const idsHolder = node.closest?.('[data-chatgpt-search-message-ids]') || node;
    const ids = String(idsHolder.getAttribute('data-chatgpt-search-message-ids') || '')
      .split(/\s+/).filter(Boolean);
    const turnNode = node.closest?.('[data-turn-key]')
      || node.closest?.('[data-content-search-turn-key]')
      || null;
    turns.push({
      role,
      text: cleanText(role, node),
      messageId: ids[0]
        || node.closest?.('[data-accepted-prompt-id]')
          ?.getAttribute('data-accepted-prompt-id')
        || null,
      turnKey: turnNode?.getAttribute('data-turn-key')
        || turnNode?.getAttribute('data-content-search-turn-key')
        || key.split(':').slice(0, -2).join(':')
        || null,
      node,
      turnNode,
    });
  }
  return turns;
}

export function observeTurns(document) {
  return observeTurnNodes(document).map(turn => ({
    role: turn.role,
    text: turn.text,
    messageId: turn.messageId,
    turnKey: turn.turnKey,
  }));
}

/**
 * Ack de missao presente no DOM? Serializado para a pagina com
 * .toString(), entao autocontido. O envelope do usuario contem o
 * marcador (instrucao de ack), logo "body contem marcador e bolha do
 * usuario nao" nunca dispara em painel Muse (#629, ack tardio 3/3 sem
 * reconciliar): conta ocorrencias. Ack existe se algum turno de
 * assistente carrega o marcador, ou se o corpo tem mais ocorrencias
 * do que bolhas do usuario + composer somados (ocorrencia fora do
 * texto que nos mesmos enviamos so pode ser a resposta).
 */
export function detectAckMarker({
  marker, assistantTexts = [], bodyText = '', userText = '',
  composerText = '',
} = {}) {
  if (!marker || typeof marker !== 'string') return false;
  const count = (text) => {
    const haystack = String(text || '');
    let total = 0;
    let index = haystack.indexOf(marker);
    while (index !== -1) {
      total += 1;
      index = haystack.indexOf(marker, index + marker.length);
    }
    return total;
  };
  if ((assistantTexts || []).some(text => count(text) > 0)) return true;
  return count(bodyText) > count(userText) + count(composerText);
}

/**
 * Find the real send control for a chat composer. Serialized into the page
 * with .toString(), so keep it self-contained.
 *
 * A loose "label contains send/enviar" search is dangerous: chat-list
 * buttons carry conversation titles such as "Enviar mensagem de teste..."
 * and sit earlier in the DOM than the composer, so the first match
 * navigates to that conversation instead of sending. Only viewport-visible
 * controls with a short, exact send label qualify, preferring the one
 * closest to the composer.
 */
export function findSendControl(document) {
  const view = document.defaultView || globalThis;
  const viewportWidth = Number(view.innerWidth) || 0;
  const viewportHeight = Number(view.innerHeight) || 0;
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = view.getComputedStyle(el);
    return r.width > 10 && r.height > 10
      && s.display !== 'none' && s.visibility !== 'hidden'
      && r.bottom > 0 && r.right > 0
      && (!viewportHeight || r.top < viewportHeight)
      && (!viewportWidth || r.left < viewportWidth);
  };
  const enabled = (el) => !el.disabled
    && el.getAttribute('aria-disabled') !== 'true'
    && !el.hasAttribute('disabled');
  const composer = document.querySelector('#prompt-textarea')
    || document.querySelector('textarea')
    || [...document.querySelectorAll('[contenteditable="true"]')].find(visible)
    || null;
  const composerRect = composer?.getBoundingClientRect() || null;
  const distance = (el) => {
    if (!composerRect) return 0;
    const r = el.getBoundingClientRect();
    const dx = (r.left + r.width / 2) - (composerRect.left + composerRect.width / 2);
    const dy = (r.top + r.height / 2) - (composerRect.top + composerRect.height / 2);
    return Math.hypot(dx, dy);
  };
  const direct = document.querySelector('[data-testid="send-button"]');
  if (direct && visible(direct) && enabled(direct)) return direct;
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const exact = new Set(['send', 'enviar', 'send message', 'enviar mensagem']);
  const candidates = [...document.querySelectorAll('button')]
    .filter(button => visible(button) && enabled(button))
    .map(button => {
      const aria = normalize(button.getAttribute('aria-label'));
      const title = normalize(button.title);
      const text = normalize(button.innerText || button.textContent);
      // Long visible text means a list/menu item, never an icon send button.
      const score = exact.has(aria) || exact.has(title) || exact.has(text) ? 0
        : text.length <= 30
          && (aria.includes('send') || aria.includes('enviar')
            || title.includes('send') || title.includes('enviar')) ? 1
          : -1;
      return { button, score };
    })
    .filter(entry => entry.score >= 0)
    .sort((a, b) => a.score - b.score || distance(a.button) - distance(b.button));
  return candidates[0]?.button || null;
}

/**
 * Find a visible control by its label for /v1/find-click. Serialized into
 * the page with .toString(), so keep it self-contained.
 *
 * A first-match "label contains needle" search clicks the wrong control:
 * asking for "Mais" hit "Mais opções" on a list item, and "Nova conversa"
 * could hit a conversation title instead of the new-chat button, both of
 * which sit earlier in the DOM. Rank matches instead: exact label first,
 * then prefix, then substring, preferring the shortest label (a real
 * control label, not a long list title). A needle of 1-2 chars (e.g. "+")
 * only matches an exact label, never a label that merely contains it.
 * Returns { element, label, match } so the caller can report what was
 * actually clicked.
 */
export function findClickControl(document, needle) {
  const view = document.defaultView || globalThis;
  const viewportWidth = Number(view.innerWidth) || 0;
  const viewportHeight = Number(view.innerHeight) || 0;
  const norm = (value) => String(value || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const target = norm(needle);
  if (!target) return null;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = view.getComputedStyle(el);
    return r.width > 0 && r.height > 0
      && s.visibility !== 'hidden' && s.display !== 'none'
      && r.bottom > 0 && r.right > 0
      && (!viewportHeight || r.top < viewportHeight)
      && (!viewportWidth || r.left < viewportWidth);
  };
  const enabled = (el) => !el.disabled
    && el.getAttribute('aria-disabled') !== 'true'
    && !el.hasAttribute('disabled');
  const selector = 'a,button,input[type="button"],input[type="submit"],'
    + 'input[type="reset"],input[type="image"],[role="button"],[role="link"],'
    + '[role="option"],[role="menuitem"],[role="menuitemradio"],'
    + '[role="menuitemcheckbox"],[role="radio"],[role="tab"],[role="switch"],summary';
  const candidates = [...document.querySelectorAll(selector)]
    .filter((el) => visible(el) && enabled(el))
    .map((el, index) => {
      const labels = [el.innerText || el.textContent, el.value,
        el.getAttribute('aria-label'), el.getAttribute('title')]
        .map((raw) => ({ raw: String(raw || '').replace(/\s+/g, ' ').trim(), norm: norm(raw) }))
        .filter((label) => label.norm);
      let best = null;
      for (const label of labels) {
        const score = label.norm === target ? 0
          : target.length <= 2 ? -1
          : label.norm.startsWith(target) ? 1
          : label.norm.includes(target) ? 2
          : -1;
        if (score < 0) continue;
        if (!best || score < best.score
            || (score === best.score && label.norm.length < best.label.norm.length)) {
          best = { score, label };
        }
      }
      return best ? { element: el, index, score: best.score, label: best.label } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.score - b.score
      || a.label.norm.length - b.label.norm.length
      || a.index - b.index);
  const winner = candidates[0];
  if (!winner) return null;
  return {
    element: winner.element,
    label: winner.label.raw.slice(0, 120),
    match: winner.score === 0 ? 'exact' : winner.score === 1 ? 'prefix' : 'substring',
  };
}
