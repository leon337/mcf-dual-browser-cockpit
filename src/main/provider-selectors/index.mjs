import { CHATGPT_SELECTORS } from './chatgpt.mjs';
import { GEMINI_SELECTORS } from './gemini.mjs';
import { MUSE_SELECTORS } from './muse.mjs';

export { CHATGPT_SELECTORS, GEMINI_SELECTORS, MUSE_SELECTORS };

export const PROVIDER_SELECTORS = Object.freeze({
  chatgpt: CHATGPT_SELECTORS,
  gemini: GEMINI_SELECTORS,
  muse: MUSE_SELECTORS,
});

export const STOP_CONTROL_LABELS = Object.freeze([
  'stop-button',
  'stop generating',
  'stop responding',
  'parar de gerar',
  'parar de responder',
  'parar resposta',
  'stop response',
  'interromper resposta',
]);

export const SEND_EXACT_LABELS = Object.freeze([
  'send',
  'enviar',
  'send message',
  'enviar mensagem',
]);

export const INTERRUPTION_BUTTON_RE = /^(racioc[ií]nio interrompido|reasoning interrupted|generation interrupted|response interrupted)$/i;
export const TRANSIENT_THINKING_RE = /^(pensando|thinking)(?:\.{0,3})?$/i;

/**
 * Isolated React Fiber inspection helper (serialized into page when needed).
 * Fails closed to null if React internals change or are absent.
 */
export function detectComposerBlockReason(composer) {
  try {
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
  } catch {
    return null;
  }
  return null;
}
