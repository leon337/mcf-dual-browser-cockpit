---
name: mcf-cockpit-assisted-auth
description: Detect login screens in the MCF Dual Browser Cockpit, keep persistent sessions, and run governed user-authorized authentication for new sites or platforms.
---

# MCF Cockpit Assisted Authentication

Use this skill whenever opening a new site or platform in the MCF Dual Browser Cockpit (`mcf-dual-browser-cockpit`), checking whether any pane requires login, or assisting the user through an OAuth or sign-in flow.

## Core Rules

1. Never expose bearer tokens, passwords, cookies, or session secrets in chat or logs.
2. Always open new web platforms with `profileId: "workspace-shared"` (unless the user explicitly asks for an isolated session) so authenticated logins persist across restarts.
3. Never choose an account or click final OAuth consent (`Permitir`, `Allow`, `Continuar`) without explicit user confirmation.
4. For password entry, 2FA, OTP, or CAPTCHA challenges, pause or hand over control (`ASSUMIR CONTROLE`) so the user completes the step directly.

## Workflow

### 1. Open or Locate the Pane

- Read the active bridge descriptor from `~/.config/mcf-dual-browser-cockpit/instances/notebook/agent-bridge.json` (port and ephemeral token).
- List panes with `GET /v1/panes` or open a new pane with `POST /v1/panes/open` using `provider: "web"`, `profileId: "workspace-shared"`, and the target `url`.

### 2. Detect Login Status Automatically

- Query `GET /v1/auth-status` (or `GET /v1/auth-status?pane=<paneId>`) on the Agent Bridge.
- Watch for `AUTH_REQUIRED` live events on `/v1/live/snapshot` or the amber `LOGIN` pill in the Cockpit UI.
- Inspect the returned `stage`, `providerHint`, `loginOptions`, `accounts`, and `popupTarget`:

  - `authenticated`: session is already active; proceed with the user's task.
  - `login_form`: ask the user which login method or account they want to use (listing `loginOptions`).
  - `oauth_account_chooser`: list the visible `accounts` and ask the user which account to select.
  - `oauth_consent`: state the requesting app and target account, and ask explicit permission before clicking `Permitir` or `Allow`.
  - `captcha_or_2fa`: inform the user and let them complete the verification directly via `ASSUMIR CONTROLE`.

### 3. Execute Authorized Selection

- When clicking inside an `accounts.google.com` popup or OAuth chooser, `HTMLElement.click()` on outer `DIV` containers may not advance the flow. Dispatch real pointer events (`Input.dispatchMouseEvent` `mousePressed` and `mouseReleased` via CDP, or `/v1/pointer` on the pane) at the center of the target element's bounding box.
- After the popup closes or the main pane redirects, re-check `GET /v1/auth-status?pane=<paneId>` to confirm `stage === "authenticated"` and `requiresAuth === false`.
