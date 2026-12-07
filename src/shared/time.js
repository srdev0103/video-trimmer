// Time formatting and parsing shared by the window and the tests.

/** 83.5 → "01:23.500", 3723.25 → "1:02:03.250". */
export function formatTime(seconds, { ms = true } = {}) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const totalMs = Math.round(seconds * 1000);
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const frac = totalMs % 1000;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  const tail = ms ? `.${String(frac).padStart(3, '0')}` : '';
  return h > 0 ? `${h}:${mm}:${ss}${tail}` : `${mm}:${ss}${tail}`;
}

/** Short human length: 8.75 → "8.8s", 95 → "1m 35s", 3725 → "1h 2m 5s". */
export function formatLength(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}h ${m}m ${s}s` : `${m}m ${s}s`;
}

/**
 * Accepts "83.5", "1:23.5", "01:23.500", "1:02:03", "1:02:03,25" and returns
 * seconds, or null when the text isn't a time.
 */
export function parseTime(text) {
  if (typeof text !== 'string') return null;
  const clean = text.trim().replace(',', '.');
  if (!/^\d+(:\d+){0,2}(\.\d*)?$/.test(clean)) return null;
  const parts = clean.split(':');
  const secs = parseFloat(parts.pop());
  const mins = parts.length ? parseInt(parts.pop(), 10) : 0;
  const hours = parts.length ? parseInt(parts.pop(), 10) : 0;
  if (parts.length) return null;
  if (clean.includes(':') && (secs >= 60 || (hours > 0 && mins >= 60))) return null;
  const value = hours * 3600 + mins * 60 + secs;
  return Number.isFinite(value) ? value : null;
}
