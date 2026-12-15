export const GEMINI_SELECTORS = Object.freeze({
  version: '2026.1',
  provider: 'gemini',
  composer: Object.freeze(['rich-textarea [contenteditable="true"]', 'textarea', '[contenteditable="true"]']),
  userTurn: 'user-query-content',
  userQueryContent: '.query-content',
  modelResponse: 'model-response, .model-response-text, .response-container',
  cancelModalPrompt: 'Cancelar geração de respostas?',
  cancelModalConfirmLabel: 'Sim, cancelar',
});
