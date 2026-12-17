import { isGenerationStopControl } from '../generation-control.mjs';
import { findSendControl } from '../message-dom.mjs';

export function buildComposerPresenceProbe() {
  return `(() => {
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
    return nodes.some(visible);
  })()`;
}

export function buildComposerReadinessProbe() {
  return `(() => {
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
  })()`;
}

export function buildDraftCleanupProbe() {
  return `(async () => {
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
  })()`;
}

export function buildInsertVerificationProbe(expectedMessage) {
  return `(() => {
    const MCF_MESSAGE_INSERT_VERIFICATION = true;
    const expected = ${JSON.stringify(expectedMessage)};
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
  })()`;
}

export function buildSendActionProbe({ blockOnActiveGeneration = true } = {}) {
  return `(() => {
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
    if (${blockOnActiveGeneration ? 'true' : 'false'}) {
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
  })()`;
}

export function buildPostSendCheckProbe(expectedMessage) {
  return `(() => {
    const expected = ${JSON.stringify(expectedMessage)};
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
  })()`;
}

/**
 * Sonda de wake-before-send (#614): estado observavel do composer antes
 * de preencher/enviar, para acordar chat ocioso sem palco/foco de GUI.
 * Modos: 'reset' instala (ou reinicia) o observador de mutacoes que
 * detecta a atividade de acordar pos-clique; 'poll' apenas le; 'cleanup'
 * desconecta o observador. Nao devolve texto da conversa: priorSending
 * e so um booleano derivado do sufixo de status da ultima bolha do
 * usuario ("ainda enviando"/"enviando..."), nunca o conteudo.
 */
export function buildWakeBeforeSendProbe(mode = 'poll') {
  const safeMode = ['reset', 'poll', 'cleanup'].includes(mode) ? mode : 'poll';
  return `(() => {
    const MCF_WAKE_BEFORE_SEND = true;
    const mode = ${JSON.stringify(safeMode)};
    const isStopControl = ${isGenerationStopControl.toString()};
    if (mode === 'cleanup') {
      try { window.__mcfWakeObserver?.observer?.disconnect(); } catch {}
      try { delete window.__mcfWakeObserver; } catch {}
      return { ok: true, cleaned: true };
    }
    if (mode === 'reset') {
      try { window.__mcfWakeObserver?.observer?.disconnect(); } catch {}
      const state = { mutations: 0, lastMutationAt: Date.now(), observer: null };
      try {
        state.observer = new MutationObserver(records => {
          state.mutations += records.length;
          state.lastMutationAt = Date.now();
        });
        state.observer.observe(document.documentElement, {
          childList: true, subtree: true, characterData: true,
        });
      } catch { state.observer = null; }
      window.__mcfWakeObserver = state;
    }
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
    const composerEditable = Boolean(composer)
      && composer.getAttribute('aria-disabled') !== 'true'
      && composer.getAttribute('contenteditable') !== 'false'
      && composer.disabled !== true
      && composer.readOnly !== true
      && (composer.isContentEditable || 'value' in composer);
    const active = document.activeElement || null;
    const composerFocused = Boolean(composer && active
      && (active === composer || composer.contains(active)));
    const rect = composer ? composer.getBoundingClientRect() : null;
    const stopControl = [...document.querySelectorAll('button')].find(button =>
      visible(button) && isStopControl({
        ariaLabel: button.getAttribute('aria-label'),
        testId: button.getAttribute('data-testid'),
        title: button.title,
        text: button.innerText,
      })
    ) || null;
    const bubbles = [
      ...document.querySelectorAll('[data-user-message-bubble]'),
      ...document.querySelectorAll('[data-message-author-role="user"]'),
      ...document.querySelectorAll('.bg-chat-user-bubble'),
      ...document.querySelectorAll('user-query-content'),
    ];
    const lastBubble = bubbles.at(-1) || null;
    const lastBubbleText = String(
      lastBubble?.innerText || lastBubble?.textContent || ''
    ).replace(/\\s+/g, ' ').trim();
    const priorSending = /(?:ainda enviando|enviando(?:\\.\\.\\.|…)|sending(?:\\.\\.\\.|…))\\s*(?:mensagem)?$/i
      .test(lastBubbleText);
    const wakeState = window.__mcfWakeObserver || null;
    return {
      ok: true,
      composerPresent: Boolean(composer),
      composerEditable,
      composerFocused,
      documentHasFocus: typeof document.hasFocus === 'function'
        ? document.hasFocus() : null,
      visibility: document.visibilityState || null,
      readyState: document.readyState || null,
      generationActive: Boolean(stopControl),
      priorSending,
      composerRect: rect ? {
        x: rect.x, y: rect.y, width: rect.width, height: rect.height,
        centerX: rect.x + rect.width / 2,
        centerY: rect.y + rect.height / 2,
      } : null,
      viewport: { width: window.innerWidth || 0, height: window.innerHeight || 0 },
      mutations: wakeState ? wakeState.mutations : null,
      msSinceLastMutation: wakeState
        ? Math.max(0, Date.now() - wakeState.lastMutationAt) : null,
    };
  })()`;
}

/**
 * Fallback de clique de wake quando webContents.sendInputEvent nao esta
 * disponivel: foco + eventos de mouse DOM no composer. E mais fraco que
 * o clique sintetico real (nao acorda todo provedor), por isso o bridge
 * marca clickMethod='dom' e o resultado como degradado.
 */
export function buildWakeDomClickProbe() {
  return `(() => {
    const MCF_WAKE_DOM_CLICK = true;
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
    if (!composer) return { ok: false, error: 'chat_composer_not_found' };
    try { composer.focus(); } catch {}
    for (const type of ['mousedown', 'mouseup', 'click']) {
      try {
        composer.dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, view: window,
        }));
      } catch {}
    }
    return { ok: true, method: 'dom' };
  })()`;
}
