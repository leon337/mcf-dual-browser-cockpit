/**
 * Releases pane references synchronously when the BrowserWindow is destroyed.
 * This must run before awaiting asynchronous bridge shutdown.
 */
export function releaseClosedWindowPaneResources({ paneRegistry, paneViews } = {}) {
  if (!paneRegistry || typeof paneRegistry.reset !== 'function') {
    throw new TypeError('pane_registry_required');
  }
  if (!paneViews || typeof paneViews.clear !== 'function') {
    throw new TypeError('pane_views_required');
  }
  paneViews.clear();
  return paneRegistry.reset();
}

/**
 * Serializes macOS Dock reactivation behind the previous window's teardown.
 * The state checks are repeated after the await to make concurrent activate
 * events idempotent. An explicit failed result is treated like a rejection.
 */
export async function reopenAfterWindowTeardown({
  teardown = Promise.resolve(),
  hasOpenWindows,
  hasMainWindow,
  createWindow,
  onTeardownError = () => {},
} = {}) {
  if (typeof hasOpenWindows !== 'function'
      || typeof hasMainWindow !== 'function'
      || typeof createWindow !== 'function'
      || typeof onTeardownError !== 'function') {
    throw new TypeError('invalid_window_reopen_dependencies');
  }

  let teardownResult;
  try {
    teardownResult = await teardown;
  } catch (error) {
    onTeardownError(error);
    return false;
  }

  if (teardownResult?.ok === false) {
    const error = teardownResult.error instanceof Error
      ? teardownResult.error
      : new Error('window_teardown_failed');
    onTeardownError(error);
    return false;
  }

  if (hasOpenWindows() || hasMainWindow()) return false;
  createWindow();
  return true;
}
