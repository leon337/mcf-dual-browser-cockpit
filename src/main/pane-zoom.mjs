/**
 * Per-profile pane zoom policy. Pure logic only: applying the factor to a
 * WebContentsView (setZoomFactor) and persisting it live in main.mjs.
 * Zoom is keyed by profileId so every pane sharing a profile (and the same
 * profile after suspend/resume or restart) keeps the same factor.
 */
export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 2;
export const ZOOM_LEVELS = Object.freeze(
  [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]);

const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function clampZoomFactor(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(number * 1000) / 1000));
}

/** action: 'in' | 'out' | 'reset'. Steps through ZOOM_LEVELS, clamped. */
export function nextZoomFactor(current, action) {
  if (action === 'reset') return 1;
  if (action !== 'in' && action !== 'out') return clampZoomFactor(current);
  const factor = clampZoomFactor(current);
  let index = 0;
  let best = Infinity;
  ZOOM_LEVELS.forEach((level, at) => {
    const distance = Math.abs(level - factor);
    if (distance < best) { best = distance; index = at; }
  });
  const next = action === 'in'
    ? Math.min(ZOOM_LEVELS.length - 1, index + 1)
    : Math.max(0, index - 1);
  return ZOOM_LEVELS[next];
}

/** Maps a Ctrl+key press inside a pane to a zoom action, or null. */
export function zoomActionForKey(key) {
  const name = String(key || '');
  if (name === '+' || name === '=') return 'in';
  if (name === '-' || name === '_') return 'out';
  if (name === '0') return 'reset';
  return null;
}

/**
 * Normalizes the persisted { profileId: factor } map. Invalid profiles and
 * the default factor (1) are dropped so the persisted state stays small.
 */
export function normalizePaneZoomByProfile(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const result = {};
  for (const [profileId, value] of Object.entries(source)) {
    if (!PROFILE_ID.test(profileId)) continue;
    const factor = clampZoomFactor(value);
    if (factor !== 1) result[profileId] = factor;
  }
  return result;
}
