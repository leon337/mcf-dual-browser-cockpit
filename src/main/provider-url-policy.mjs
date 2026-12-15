// Provider panes must never restore/persist another provider's site.
// A Gemini pane that was navigated to ChatGPT (e.g. by an identity
// bootstrap) would otherwise keep the Gemini label while using a
// ChatGPT account. Restored URLs are validated against the pane's
// provider; mismatches fall back to the provider's home URL.

const PROVIDER_HOSTS = Object.freeze({
  gemini: Object.freeze(['gemini.google.com', 'accounts.google.com']),
  chatgpt: Object.freeze(['chatgpt.com', 'chat.openai.com', 'auth.openai.com', 'auth0.openai.com']),
});

export function isProviderUrl(provider, value) {
  const hosts = PROVIDER_HOSTS[provider];
  if (!hosts) return true; // web panes may show any http(s) site
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) && hosts.includes(parsed.hostname);
  } catch {
    return false;
  }
}

export function normalizeProviderUrl(value, provider, fallback) {
  if (typeof value !== 'string') return fallback;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) return fallback;
    return isProviderUrl(provider, parsed.href) ? parsed.href : fallback;
  } catch {
    return fallback;
  }
}
