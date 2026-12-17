// File names for exports. Shared by the main process and the tests.

/** "Clip.mp4" → "Clip (trimmed).mp4". */
export function exportName(sourceName, ext) {
  return `${String(sourceName).replace(/\.[^.]+$/, '')} (trimmed).${ext}`;
}

/**
 * The first of "name.ext", "name 2.ext", "name 3.ext"… for which taken()
 * is false, so an export never replaces an existing file.
 */
export function freeName(name, taken, limit = 10000) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 1; n < limit; n++) {
    const candidate = n === 1 ? name : `${base} ${n}${ext}`;
    if (!taken(candidate)) return candidate;
  }
  throw new Error('Could not find a free file name.');
}
