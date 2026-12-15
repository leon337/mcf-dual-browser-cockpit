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
