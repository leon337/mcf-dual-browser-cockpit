import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AUTH_PROBE_SCRIPT, classifyAuthSurface, sanitizeAuthUrl } from '../src/main/auth-detector.mjs';
import { LocalAgentBridge } from '../src/main/bridge.mjs';

test('sanitizeAuthUrl strips query, hash, and credentials', () => {
  assert.equal(
    sanitizeAuthUrl('https://user:secret@accounts.google.com/v3/signin/accountchooser?flowName=GlifWebSignIn#frag'),
    'https://accounts.google.com/v3/signin/accountchooser',
  );
  assert.equal(sanitizeAuthUrl('javascript:alert(1)'), null);
});

test('classifyAuthSurface detects login_form on login URLs and password forms', () => {
  const res = classifyAuthSurface({
    url: 'https://claude.ai/login?returnTo=%2Fnew',
    title: 'Log in - Claude',
    text: 'Welcome back. Continue with Google or enter your email.',
    hasEmailOrUsernameField: true,
    loginButtons: ['Continue with Google', 'Continue with email'],
  });
  assert.equal(res.requiresAuth, true);
  assert.equal(res.stage, 'login_form');
  assert.equal(res.providerHint, 'anthropic');
  assert.equal(res.url, 'https://claude.ai/login');
  assert.deepEqual(res.loginOptions, ['Continue with Google', 'Continue with email']);
});

test('classifyAuthSurface detects OAuth account chooser and consent popups', () => {
  const chooser = classifyAuthSurface({
    url: 'https://claude.ai/login',
    title: 'Claude',
    popups: [{
      url: 'https://accounts.google.com/v3/signin/accountchooser?client_id=123',
      title: 'Fazer login - Contas do Google',
      text: 'Escolha uma conta para prosseguir para claude.ai',
      accounts: ['potiguaradm23@gmail.com', 'outra@gmail.com'],
      loginButtons: ['Usar outra conta'],
    }],
  });
  assert.equal(chooser.requiresAuth, true);
  assert.equal(chooser.stage, 'oauth_account_chooser');
  assert.equal(chooser.providerHint, 'google');
  assert.deepEqual(chooser.accounts, ['potiguaradm23@gmail.com', 'outra@gmail.com']);
  assert.equal(chooser.popupTarget?.url, 'https://accounts.google.com/v3/signin/accountchooser');

  const consent = classifyAuthSurface({
    url: 'https://claude.ai/login',
    title: 'Claude',
    popups: [{
      url: 'https://accounts.google.com/signin/oauth/consent?authuser=0',
      title: 'Solicitar permissão',
      text: 'claude.ai quer acessar sua Conta do Google',
      loginButtons: ['Cancelar', 'Permitir'],
    }],
  });
  assert.equal(consent.requiresAuth, true);
  assert.equal(consent.stage, 'oauth_consent');
  assert.equal(consent.popupTarget?.stage, 'oauth_consent');
});

test('classifyAuthSurface detects 2FA or CAPTCHA challenges', () => {
  const res = classifyAuthSurface({
    url: 'https://auth.openai.com/mfa',
    title: 'Two-factor authentication',
    text: 'Enter the 6-digit verification code from your authenticator app.',
    hasOtpOr2FAField: true,
  });
  assert.equal(res.requiresAuth, true);
  assert.equal(res.stage, 'captcha_or_2fa');
  assert.equal(res.hasCaptchaOr2FA, true);
});

test('classifyAuthSurface does not false-positive on authenticated workspace', () => {
  const res = classifyAuthSurface({
    url: 'https://claude.ai/new',
    title: 'Nova conversa - Claude',
    text: 'Como posso ajudar hoje? Aqui está um exemplo de tela de login.',
    hasWorkspaceComposer: true,
    loginButtons: [],
  });
  assert.equal(res.requiresAuth, false);
  assert.equal(res.stage, 'authenticated');
});

test('GET /v1/auth-status inspects single pane and all panes even when paused', async () => {
  const fakeWc = (url, title, probe) => ({
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => url,
    getTitle: () => title,
    executeJavaScript: async () => probe,
  });

  const panes = new Map([
    ['chat', fakeWc('https://chatgpt.com/', 'ChatGPT', {
      url: 'https://chatgpt.com/',
      title: 'ChatGPT',
      text: 'Pergunte ao ChatGPT',
      hasWorkspaceComposer: true,
      loginButtons: [],
    })],
    ['pane-muse', fakeWc('https://muse.ai/login', 'Login - Muse', {
      url: 'https://muse.ai/login',
      title: 'Login - Muse',
      text: 'Sign in to Muse',
      hasPasswordField: true,
      hasEmailOrUsernameField: true,
      loginButtons: ['Sign in', 'Continue with Google'],
    })],
  ]);

  const bridge = new LocalAgentBridge({
    getWorkspaceWebContents: () => panes.get('chat'),
    getPaneWebContents: (id) => panes.get(id) ?? null,
    listPanes: () => [
      { id: 'chat', pane: 'chat', provider: 'chatgpt', label: 'ChatGPT' },
      { id: 'pane-muse', pane: 'pane-muse', provider: 'web', label: 'Muse' },
    ],
    captureDir: '/tmp',
    instanceId: 'test-auth',
  });
  await bridge.start(0);
  bridge.setPaused(true);

  const request = (reqPath) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: bridge.port,
      path: reqPath,
      method: 'GET',
      headers: {
        authorization: `Bearer ${bridge.token}`,
        'x-mcf-instance': 'test-auth',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });

  try {
    const all = await request('/v1/auth-status');
    assert.equal(all.status, 200);
    assert.equal(all.body.ok, true);
    assert.equal(all.body.panes.length, 2);
    assert.equal(all.body.panes[0].requiresAuth, false);
    assert.equal(all.body.panes[1].requiresAuth, true);
    assert.equal(all.body.panes[1].stage, 'login_form');

    const single = await request('/v1/auth-status?pane=pane-muse');
    assert.equal(single.status, 200);
    assert.equal(single.body.ok, true);
    assert.equal(single.body.pane, 'pane-muse');
    assert.equal(single.body.auth.requiresAuth, true);
    assert.equal(single.body.auth.stage, 'login_form');
  } finally {
    await bridge.stop();
  }
});

test('classifyAuthSurface does not false-positive on logged-in Muse pane mentioning captcha/2FA', () => {
  const res = classifyAuthSurface({
    url: 'https://muse.ai/',
    title: 'Conversa — Sofia',
    text: 'O alerta tela de login detectada (captcha_or_2fa) é um erro. Confirme que você é humano, código de verificação e passkey foram só citados na conversa.',
    hasWorkspaceComposer: true,
    loginButtons: ['Fazer login'],
  });
  assert.equal(res.requiresAuth, false);
  assert.equal(res.stage, 'authenticated');
  assert.equal(res.hasCaptchaOr2FA, false);
});

test('AUTH_PROBE_SCRIPT recognizes the Muse message composer', () => {
  assert.ok(AUTH_PROBE_SCRIPT.includes('textarea[aria-label="Mensagem"]'));
});
