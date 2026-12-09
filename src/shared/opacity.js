// Window opacity, in percent. Shared by the main process and the window.

export const MIN_OPACITY = 30; // below this the window gets hard to find again on a busy screen
export const MAX_OPACITY = 100;

/** A whole percentage within the allowed range (fully opaque for anything unreadable). */
export function clampOpacity(value) {
  const n = value == null || value === '' ? NaN : Math.round(Number(value));
  if (!Number.isFinite(n)) return MAX_OPACITY;
  return Math.min(MAX_OPACITY, Math.max(MIN_OPACITY, n));
}
