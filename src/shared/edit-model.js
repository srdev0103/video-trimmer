// The edit: a start/end trim plus the clip split into segments, any of which
// can be removed. Every function returns a new edit and never mutates.
//
//   duration   length of the source in seconds
//   inPoint    trim start (the "start" handle)
//   outPoint   trim end (the "end" handle)
//   segments   [{ start, end, removed }], contiguous, covering 0…duration
//   blurs      [{ id, start, end, strength, aspect, strokes }]: painted areas
//              of the picture that are blurred from start to end (source
//              time). Each stroke is { erase, size, points: [[x, y], …] },
//              with x, y and size as fractions of the picture's width/height
//              (size: of its width), so they fit any resolution.

/** Shortest piece the editor lets you make, in seconds. */
export const MIN_LEN = 0.05;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (t) => Math.round(t * 1000) / 1000; // keep times to the millisecond

export function createEdit(duration) {
  const d = round(duration);
  return { duration: d, inPoint: 0, outPoint: d, segments: [{ start: 0, end: d, removed: false }], blurs: [] };
}

/** Index of the segment under time t. */
export function segmentIndexAt(edit, t) {
  const { segments } = edit;
  for (let i = 0; i < segments.length; i++) {
    if (t < segments[i].end) return i;
  }
  return segments.length - 1;
}

/** Splits the segment under t in two. Unchanged if t is too close to an edge. */
export function splitAt(edit, t) {
  t = round(t);
  const i = segmentIndexAt(edit, t);
  const seg = edit.segments[i];
  if (t - seg.start < MIN_LEN || seg.end - t < MIN_LEN) return edit;
  const segments = [
    ...edit.segments.slice(0, i),
    { start: seg.start, end: t, removed: seg.removed },
    { start: t, end: seg.end, removed: seg.removed },
    ...edit.segments.slice(i + 1),
  ];
  return { ...edit, segments };
}

export function setRemoved(edit, index, removed) {
  if (!edit.segments[index] || edit.segments[index].removed === removed) return edit;
  const segments = edit.segments.map((s, i) => (i === index ? { ...s, removed } : s));
  return { ...edit, segments };
}

export function toggleRemoved(edit, index) {
  const seg = edit.segments[index];
  return seg ? setRemoved(edit, index, !seg.removed) : edit;
}

/** Moves the split at the start of segments[index] (index ≥ 1). */
export function moveSplit(edit, index, t) {
  if (index < 1 || index >= edit.segments.length) return edit;
  const prev = edit.segments[index - 1];
  const next = edit.segments[index];
  t = round(clamp(t, prev.start + MIN_LEN, next.end - MIN_LEN));
  if (t === next.start) return edit;
  const segments = edit.segments.map((s, i) => {
    if (i === index - 1) return { ...s, end: t };
    if (i === index) return { ...s, start: t };
    return s;
  });
  return { ...edit, segments };
}

/** Joins segments[index - 1] and segments[index]. The result is removed only if both were. */
export function removeSplit(edit, index) {
  if (index < 1 || index >= edit.segments.length) return edit;
  const a = edit.segments[index - 1];
  const b = edit.segments[index];
  const merged = { start: a.start, end: b.end, removed: a.removed && b.removed };
  const segments = [...edit.segments.slice(0, index - 1), merged, ...edit.segments.slice(index + 1)];
  return { ...edit, segments };
}

export function setIn(edit, t) {
  const inPoint = round(clamp(t, 0, edit.outPoint - MIN_LEN));
  return inPoint === edit.inPoint ? edit : { ...edit, inPoint };
}

export function setOut(edit, t) {
  const outPoint = round(clamp(t, edit.inPoint + MIN_LEN, edit.duration));
  return outPoint === edit.outPoint ? edit : { ...edit, outPoint };
}

/**
 * The parts of the source that end up in the exported video, in order:
 * kept segments clipped to the in/out points, with touching parts joined.
 */
export function keptRanges(edit) {
  const ranges = [];
  for (const seg of edit.segments) {
    if (seg.removed) continue;
    const start = Math.max(seg.start, edit.inPoint);
    const end = Math.min(seg.end, edit.outPoint);
    if (end - start < 0.01) continue;
    const last = ranges[ranges.length - 1];
    if (last && Math.abs(last.end - start) < 0.0005) last.end = end;
    else ranges.push({ start, end });
  }
  return ranges;
}

export function totalLength(ranges) {
  return ranges.reduce((sum, r) => sum + (r.end - r.start), 0);
}

/** True when the edit would export the whole source untouched. */
export function isUntouched(edit) {
  const r = keptRanges(edit);
  return r.length === 1 && r[0].start <= 0.0005 && r[0].end >= edit.duration - 0.0005;
}

// ---------------------------------------------------------------- blurred areas

/** How strong each blur is: its radius (Gaussian sigma) as a fraction of the picture's short side. */
export const BLUR_STRENGTHS = { light: 0.01, medium: 0.02, strong: 0.04 };

export const blursOf = (edit) => edit?.blurs ?? [];

/** Whether an area has anything painted (strokes that only erase leave nothing). */
export const isPainted = (area) => area.strokes.some((s) => !s.erase);

/** The edit's blurred areas that have something painted. */
export const paintedBlurs = (edit) => blursOf(edit).filter(isPainted);

/**
 * Adds an empty area, blurred over the whole video unless start/end are
 * given. Returns the new edit; the area's id is `newBlurId(edit)`.
 */
export function addBlur(edit, { start = 0, end = edit.duration, strength = 'medium', aspect = 16 / 9 } = {}) {
  const id = newBlurId(edit);
  const area = { id, ...blurSpan(edit, start, end), strength: BLUR_STRENGTHS[strength] ? strength : 'medium', aspect, strokes: [] };
  return { ...edit, blurs: [...blursOf(edit), area] };
}

export const newBlurId = (edit) => blursOf(edit).reduce((max, b) => Math.max(max, b.id), 0) + 1;

export function removeBlur(edit, id) {
  const blurs = blursOf(edit).filter((b) => b.id !== id);
  return blurs.length === blursOf(edit).length ? edit : { ...edit, blurs };
}

function changeBlur(edit, id, fn) {
  let changed = false;
  const blurs = blursOf(edit).map((b) => {
    if (b.id !== id) return b;
    const next = fn(b);
    if (next !== b) changed = true;
    return next;
  });
  return changed ? { ...edit, blurs } : edit;
}

const roundPoint = (v) => Math.round(clamp(v, -0.5, 1.5) * 10000) / 10000;

/** Adds a brush (or eraser) stroke to an area. */
export function addStroke(edit, id, { erase = false, size, points }) {
  if (!points?.length || !(size > 0)) return edit;
  const stroke = { erase: Boolean(erase), size: Math.round(clamp(size, 0.002, 1) * 10000) / 10000, points: points.map(([x, y]) => [roundPoint(x), roundPoint(y)]) };
  return changeBlur(edit, id, (b) => ({ ...b, strokes: [...b.strokes, stroke] }));
}

/** Clears an area's painting, keeping its times and strength. */
export function clearStrokes(edit, id) {
  return changeBlur(edit, id, (b) => (b.strokes.length ? { ...b, strokes: [] } : b));
}

export function setBlurStrength(edit, id, strength) {
  if (!BLUR_STRENGTHS[strength]) return edit;
  return changeBlur(edit, id, (b) => (b.strength === strength ? b : { ...b, strength }));
}

function blurSpan(edit, start, end) {
  const s = round(clamp(start, 0, edit.duration - MIN_LEN));
  const e = round(clamp(end, s + MIN_LEN, edit.duration));
  return { start: s, end: e };
}

/** Sets when an area is blurred. A start past its end moves the end along, and the other way round. */
export function setBlurTimes(edit, id, { start, end }) {
  return changeBlur(edit, id, (b) => {
    let s = start ?? b.start;
    let e = end ?? b.end;
    if (e - s < MIN_LEN) {
      if (start !== undefined) e = Math.min(edit.duration, s + Math.max(MIN_LEN, b.end - b.start));
      else s = Math.max(0, e - Math.max(MIN_LEN, b.end - b.start));
    }
    const span = blurSpan(edit, s, e);
    return span.start === b.start && span.end === b.end ? b : { ...b, ...span };
  });
}

/** Whether an area covers the whole video. */
export const coversWholeVideo = (edit, area) => area.start <= 0.0005 && area.end >= edit.duration - 0.0005;
