// Automatic login-screen and OAuth flow detection (strictly read-only, zero credentials/cookies).

const AUTH_URL_PATH_RE = /\/(login|signin|sign-in|log-in|auth|oauth|oauth2|sso|entrar|acessar|session\/new|accountchooser)(\/|$|\?)/i;
const AUTH_HOST_RE = /^(accounts\.google\.com|auth\.openai\.com|login\.microsoftonline\.com|login\.live\.com|appleid\.apple\.com)$/i;
const OAUTH_CHOOSER_TEXT_RE = /(choose an account|escolha uma conta|usar outra conta|use another account|select an account|selecione uma conta)/i;
const OAUTH_CONSENT_TEXT_RE = /(wants to access your|quer acessar sua conta|solicitar permissão|request for permission|authorize|autorizar acesso|continue as|continuar como)/i;
const TWO_FA_OR_CAPTCHA_RE = /(two-factor|2fa|verification code|código de verificação|authenticator|verify you are human|confirme que você é humano|i'm not a robot|não sou um robô|hcaptcha|recaptcha|turnstile|passkey|security key|chave de segurança)/i;
const LOGIN_BUTTON_RE = /(sign in|log in|login|entrar|fazer login|continuar com|continue with|sign in with|iniciar sessão|create account|criar conta|get started|permitir|allow|autorizar|authorize)/i;
const CONSENT_BUTTON_RE = /^(permitir|allow|continuar|continue|autorizar|authorize|aceitar|accept)$/i;
const LOGIN_PAGE_TEXT_RE = /(sign in|log in|entrar|fazer login|continue with google|continuar com o google|welcome back|bem-vindo de volta|create your account|crie sua conta|acessar sua conta)/i;

export function sanitizeAuthUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href.slice(0, 500);
  } catch {
    return null;
  }
}

export function inferProviderHint(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host === 'accounts.google.com') return 'google';
    if (host === 'auth.openai.com' || host.endsWith('chatgpt.com')) return 'openai';
    if (host === 'claude.ai' || host.endsWith('.claude.ai')) return 'anthropic';
    if (host === 'github.com' || host.endsWith('.github.com')) return 'github';
    if (host === 'login.microsoftonline.com' || host === 'login.live.com') return 'microsoft';
    if (host === 'appleid.apple.com') return 'apple';
    if (host === 'muse.ai' || host.endsWith('.muse.ai')) return 'muse';
    return host.replace(/^www\./, '').slice(0, 80) || null;
  } catch {
    return null;
  }
}

function uniqueStrings(values, limit = 12) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(values) ? values : []) {
    const val = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= limit) break;
  }
  return out;
}

function classifySingleSurface(surface = {}) {
  const rawUrl = typeof surface.url === 'string' ? surface.url : '';
  const cleanUrl = sanitizeAuthUrl(rawUrl);
  const title = String(surface.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const text = String(surface.text || '').slice(0, 6000);
  const hasPasswordField = Boolean(surface.hasPasswordField);
  const hasEmailOrUsernameField = Boolean(surface.hasEmailOrUsernameField);
  const hasOtpOr2FAField = Boolean(surface.hasOtpOr2FAField);
  const hasCaptchaOrChallenge = Boolean(surface.hasCaptchaOrChallenge);
  const loginButtons = uniqueStrings(surface.loginButtons, 12);
  const accounts = uniqueStrings(surface.accounts, 8);
  const hasWorkspaceComposer = Boolean(surface.hasWorkspaceComposer);
  const providerHint = inferProviderHint(rawUrl);

  let host = '';
  let pathname = '';
  try {
    const parsed = new URL(rawUrl);
    host = parsed.hostname.toLowerCase();
    pathname = parsed.pathname || '';
  } catch {}

  const authUrlMatch = AUTH_HOST_RE.test(host) || AUTH_URL_PATH_RE.test(pathname);
  const hasCaptchaOr2FA = hasOtpOr2FAField || hasCaptchaOrChallenge || TWO_FA_OR_CAPTCHA_RE.test(`${title}\n${text.slice(0, 2000)}`);
  const hasConsentButton = loginButtons.some(label => CONSENT_BUTTON_RE.test(label));

  // A visible workspace composer with no password/OTP/captcha challenge is
  // strong evidence of an authenticated session. Conversation content may
  // legitimately mention login, 2FA or captcha; that text alone must not
  // flip an already logged-in pane (e.g. Muse) to requiresAuth.
  const authenticatedWorkspace =
    hasWorkspaceComposer && !hasPasswordField && !hasOtpOr2FAField && !hasCaptchaOrChallenge;
  if (authenticatedWorkspace && !authUrlMatch) {
    return {
      requiresAuth: false,
      stage: 'authenticated',
      providerHint,
      url: cleanUrl,
      title,
      loginOptions: [],
      accounts: [],
      hasPasswordField: false,
      hasEmailOrUsernameField: false,
      hasCaptchaOr2FA: false,
    };
  }

  if (hasCaptchaOr2FA && (authUrlMatch || hasPasswordField || hasOtpOr2FAField || hasCaptchaOrChallenge)) {
    return {
      requiresAuth: true,
      stage: 'captcha_or_2fa',
      providerHint,
      url: cleanUrl,
      title,
      loginOptions: loginButtons,
      accounts,
      hasPasswordField,
      hasEmailOrUsernameField,
      hasCaptchaOr2FA: true,
    };
  }

  if (
    (host === 'accounts.google.com' && pathname.includes('accountchooser')) ||
    (accounts.length > 0 && OAUTH_CHOOSER_TEXT_RE.test(`${title}\n${text}`))
  ) {
    return {
      requiresAuth: true,
      stage: 'oauth_account_chooser',
      providerHint: providerHint || 'google',
      url: cleanUrl,
      title,
      loginOptions: loginButtons,
      accounts,
      hasPasswordField,
      hasEmailOrUsernameField,
      hasCaptchaOr2FA: false,
    };
  }

  if (
    OAUTH_CONSENT_TEXT_RE.test(`${title}\n${text.slice(0, 2500)}`) &&
    (authUrlMatch || hasConsentButton)
  ) {
    return {
      requiresAuth: true,
      stage: 'oauth_consent',
      providerHint,
      url: cleanUrl,
      title,
      loginOptions: loginButtons,
      accounts,
      hasPasswordField,
      hasEmailOrUsernameField,
      hasCaptchaOr2FA: false,
    };
  }

  const looksLikeLoginGate =
    hasPasswordField ||
    authUrlMatch ||
    (hasEmailOrUsernameField && loginButtons.length > 0) ||
    (!hasWorkspaceComposer &&
      loginButtons.some(label => LOGIN_BUTTON_RE.test(label)) &&
      LOGIN_PAGE_TEXT_RE.test(`${title}\n${text.slice(0, 1200)}`));

  if (looksLikeLoginGate) {
    return {
      requiresAuth: true,
      stage: 'login_form',
      providerHint,
      url: cleanUrl,
      title,
      loginOptions: loginButtons,
      accounts,
      hasPasswordField,
      hasEmailOrUsernameField,
      hasCaptchaOr2FA: false,
    };
  }

  return {
    requiresAuth: false,
    stage: 'authenticated',
    providerHint,
    url: cleanUrl,
    title,
    loginOptions: [],
    accounts: [],
    hasPasswordField: false,
    hasEmailOrUsernameField: false,
    hasCaptchaOr2FA: false,
  };
}

export function classifyAuthSurface(input = {}) {
  const mainResult = classifySingleSurface(input);
  const popups = Array.isArray(input.popups) ? input.popups : [];
  let popupTarget = null;

  for (const popup of popups) {
    const popupResult = classifySingleSurface(popup);
    if (popupResult.requiresAuth || AUTH_HOST_RE.test(popupResult.providerHint === 'google' ? 'accounts.google.com' : '')) {
      popupTarget = {
        url: popupResult.url,
        title: popupResult.title,
        stage: popupResult.requiresAuth ? popupResult.stage : 'oauth_popup',
        providerHint: popupResult.providerHint,
        loginOptions: popupResult.loginOptions,
        accounts: popupResult.accounts,
      };
      break;
    }
  }

  if (popupTarget) {
    return {
      requiresAuth: true,
      stage: popupTarget.stage,
      providerHint: popupTarget.providerHint || mainResult.providerHint,
      url: mainResult.url,
      title: mainResult.title,
      loginOptions: uniqueStrings([...popupTarget.loginOptions, ...mainResult.loginOptions], 12),
      accounts: popupTarget.accounts.length ? popupTarget.accounts : mainResult.accounts,
      hasPasswordField: mainResult.hasPasswordField,
      hasEmailOrUsernameField: mainResult.hasEmailOrUsernameField,
      hasCaptchaOr2FA: mainResult.hasCaptchaOr2FA || popupTarget.stage === 'captcha_or_2fa',
      popupTarget: {
        url: popupTarget.url,
        title: popupTarget.title,
        stage: popupTarget.stage,
      },
      checkedAt: new Date().toISOString(),
    };
  }

  return {
    ...mainResult,
    popupTarget: null,
    checkedAt: new Date().toISOString(),
  };
}

export const AUTH_PROBE_SCRIPT = `(() => {
  const visible = (el) => {
    if (!(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };

  const inputs = [...document.querySelectorAll('input, textarea')].filter(visible);
  const hasPasswordField = inputs.some(el => String(el.type || '').toLowerCase() === 'password');
  const hasEmailOrUsernameField = inputs.some(el => {
    const type = String(el.type || '').toLowerCase();
    const name = String(el.name || el.id || '').toLowerCase();
    const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
    return type === 'email' || ac === 'email' || ac === 'username' || /email|user|login/.test(name);
  });
  const hasOtpOr2FAField = inputs.some(el => {
    const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
    const name = String(el.name || el.id || '').toLowerCase();
    return ac === 'one-time-code' || /otp|totp|2fa|code/.test(name);
  });

  const hasWorkspaceComposer = Boolean(
    document.querySelector('#prompt-textarea, [data-testid="composer"], rich-textarea, div.ProseMirror[contenteditable="true"], textarea[aria-label="Mensagem"], textarea[placeholder="Mensagem"], textarea[aria-label="Message"], textarea[placeholder="Message"]')
  );

  const hasCaptchaOrChallenge = [...document.querySelectorAll('iframe, div')]
    .slice(0, 200)
    .some(el => {
      if (!visible(el)) return false;
      const src = String(el.getAttribute('src') || '').toLowerCase();
      const title = String(el.getAttribute('title') || '').toLowerCase();
      return /recaptcha|hcaptcha|turnstile|challenges\.cloudflare/.test(src + ' ' + title);
    });

  const authLabelRe = /(sign in|log in|login|entrar|fazer login|continuar com|continue with|sign in with|iniciar sessao|iniciar sessão|create account|criar conta|permitir|allow|continuar|continue|autorizar|authorize)/i;
  const loginButtons = [];
  const seenBtn = new Set();
  for (const el of document.querySelectorAll('button, a, [role="button"], input[type="submit"]')) {
    if (!visible(el)) continue;
    const label = String(el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    if (!label || label.length > 90 || !authLabelRe.test(label)) continue;
    const key = label.toLowerCase();
    if (seenBtn.has(key)) continue;
    seenBtn.add(key);
    loginButtons.push(label);
    if (loginButtons.length >= 12) break;
  }

  const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/g;
  const accounts = [];
  const seenAcc = new Set();
  for (const el of document.querySelectorAll('[data-identifier], [data-email], li, [role="link"], [role="button"]')) {
    if (!visible(el)) continue;
    const attrEmail = el.getAttribute('data-identifier') || el.getAttribute('data-email');
    if (attrEmail && !seenAcc.has(attrEmail.toLowerCase())) {
      seenAcc.add(attrEmail.toLowerCase());
      accounts.push(attrEmail.trim());
    }
    const text = String(el.innerText || '');
    const matches = text.match(emailRe) || [];
    for (const m of matches) {
      const k = m.toLowerCase();
      if (!seenAcc.has(k)) {
        seenAcc.add(k);
        accounts.push(m);
      }
    }
    if (accounts.length >= 8) break;
  }

  return {
    url: location.href,
    title: document.title,
    text: (document.body?.innerText || '').slice(0, 6000),
    hasPasswordField,
    hasEmailOrUsernameField,
    hasOtpOr2FAField,
    hasCaptchaOrChallenge,
    hasWorkspaceComposer,
    loginButtons,
    accounts,
  };
})()`;
