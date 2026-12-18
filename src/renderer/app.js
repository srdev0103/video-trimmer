// Video Trimmer — the window.
import { formatTime, formatLength, parseTime } from '../shared/time.js';
import * as M from '../shared/edit-model.js';
import { FORMATS, CODEC_LABELS, QUALITIES, RESOLUTIONS, canCutLosslessly } from '../shared/formats.js';
import { MIN_OPACITY, clampOpacity } from '../shared/opacity.js';
import { exportName } from '../shared/naming.js';

const vt = window.vt;
const $ = (id) => document.getElementById(id);
const video = $('video');
const HANDLE_W = 14;

const S = {
  platform: 'darwin',
  video: null, // what main returned from load(): { id, path, name, ext, size, info, url, playable }
  expectedSrc: '',
  ready: false,
  usingProxy: false,
  edit: null,
  fps: 30,
  view: { start: 0, len: 1 },
  previewing: false,
  exporting: false,
  gesture: null,
};
const history = { undo: [], redo: [] };
const settings = loadSettings();

// Every video in the list. The one in the editor is `active`; its edit,
// undo history, view and thumbnails live in S / history / the thumbnail
// cache while it's open, and are put back on the item when another opens.
const items = [];
let active = null;
let nextKey = 1;
let batch = null; // a running "Export all"
let single = null; // a running "Export this video": { item, output, started }
// The progress window can be hidden while an export runs; progress then
// shows in the sidebar, and the result stays there when it finishes.
const ex = { hidden: false, outcome: null, pct: 0, filePct: 0, eta: '', title: '', sub: '' };
let selfTestMode = false;

// ================================================================ helpers

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const duration = () => S.edit?.duration ?? 0;
const now = () => video.currentTime || 0;
const isMac = () => S.platform === 'darwin';
const modKey = () => (isMac() ? '⌘' : 'Ctrl');

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'html') node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}
const icon = (name) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
};
function setIcon(button, name) {
  button.querySelector('use').setAttribute('href', `#i-${name}`);
}

let toastTimer = null;
function toast(message, kind = '') {
  const t = $('toast');
  t.textContent = message;
  t.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = kind), kind === 'error' ? 5000 : 2600);
}

/** "0:06.000", "1:02:03.250": like formatTime without the leading zero. */
const shortTime = (t) => formatTime(t).replace(/^0(\d:)/, '$1');

function formatBytes(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1e3))} KB`;
}

/** Start of the frame showing at time t. */
const frameStart = (t) => Math.min(duration(), Math.floor(t * S.fps + 1e-3) / S.fps);
/** End of the frame showing at time t (so that frame is included). */
const frameEnd = (t) => Math.min(duration(), (Math.floor(t * S.fps + 1e-3) + 1) / S.fps);
const snapFrame = (t) => clamp(Math.round(t * S.fps) / S.fps, 0, duration());

function loadSettings() {
  const defaults = { mode: 'precise', format: 'mp4', codec: 'h264', quality: 'balanced', resolution: 0, includeAudio: true, muted: false };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem('vt.settings') || '{}') };
  } catch {
    return defaults;
  }
}
function saveSettings() {
  localStorage.setItem('vt.settings', JSON.stringify(settings));
}

// ================================================================ opening a video

async function chooseAndOpen() {
  const files = await vt.chooseVideos();
  if (files?.length) addVideos(files);
}

/** Adds videos (files, or folders of them) to the list. The first one opens if nothing is open yet. */
async function addVideos(paths) {
  if (!paths?.length) return;
  let files = [];
  try {
    files = await vt.expand(paths);
  } catch {
    files = [];
  }
  if (!files.length) {
    toast('No videos found there.', 'error');
    return;
  }
  const fresh = [];
  for (const p of files) {
    if (items.some((it) => it.path === p)) continue;
    const item = {
      key: nextKey++, path: p, name: p.split(/[\\/]/).pop(), status: 'loading', error: '', desc: null,
      edit: null, undo: [], redo: [], view: null, time: 0, usingProxy: false, proxyUrl: null, thumbs: null, poster: null, result: null,
    };
    items.push(item);
    fresh.push(item);
  }
  if (!fresh.length) {
    activate(items.find((it) => it.path === files[0]));
    toast(files.length === 1 ? 'That video is already in the list.' : 'Those videos are already in the list.');
    return;
  }
  document.body.classList.remove('no-items');
  renderClips();
  if (fresh.length > 1) toast(`Added ${fresh.length} videos`);
  for (const item of fresh) {
    try {
      item.desc = await vt.load(item.path);
      item.name = item.desc.name;
      item.status = 'ready';
    } catch (err) {
      item.status = 'error';
      item.error = err.message;
    }
    if (!items.includes(item)) { // removed while it was loading
      if (item.desc) vt.closeVideo(item.desc.id);
      continue;
    }
    renderClips();
    if (item.status === 'ready') {
      loadPoster(item);
      if (!active) activate(item);
    } else if (fresh.length === 1) {
      toast(item.error, 'error');
    }
  }
  setupExportOptions();
  renderExportPanel();
}

/** A small picture for the list. */
async function loadPoster(item, attempt = 0) {
  if (!item.desc?.info.video || item.poster) return;
  const t = Math.min(item.desc.info.duration / 3, 3);
  const url = await vt.thumb(item.desc.id, t, 76).catch(() => null);
  if (url) {
    item.poster = url;
    renderClips();
  } else if (attempt < 4 && items.includes(item)) {
    setTimeout(() => loadPoster(item, attempt + 1), 1500); // the timeline's thumbnails went first
  }
}

/** Puts the open video's edit, history and view back on its item. */
function stash() {
  if (!active) return;
  active.edit = S.edit;
  active.undo = history.undo;
  active.redo = history.redo;
  if (S.ready) {
    active.view = { ...S.view };
    active.time = now();
  }
  active.thumbs = { cache: thumbCache, times: cachedTimes };
}

/** Opens a video from the list in the editor, exactly as it was left. */
function activate(item) {
  if (!item || item === active) return;
  if (item.status !== 'ready') {
    if (item.status === 'error') toast(item.error, 'error');
    return;
  }
  stash();
  stopPreview();
  video.pause();
  clearTimeout(loadTimer);
  active = item;
  const desc = item.desc;
  S.video = desc;
  S.ready = false;
  S.usingProxy = false;
  S.edit = item.edit;
  S.fps = desc.info.video?.fps || 30;
  history.undo = item.undo;
  history.redo = item.redo;
  thumbsWanted = new Set();
  thumbGen++;
  vt.cancelThumbs();
  $('thumbs').replaceChildren();
  thumbCache = item.thumbs?.cache ?? new Map();
  cachedTimes = item.thumbs?.times ?? [];
  showFileInfo(desc);
  document.body.classList.remove('no-video');
  setupExportOptions();
  render();
  if (item.proxyUrl) {
    S.usingProxy = true;
    showOverlay({ text: 'Loading…' });
    attachSource(item.proxyUrl);
  } else if (desc.playable) playDirect();
  else useProxy();
}

function showFileInfo(desc) {
  document.title = `${desc.name} — Video Trimmer`;
  document.body.classList.toggle('audio-only', !desc.info.video);
  $('file-name').textContent = desc.name;
  $('file-name').title = desc.path;
  const v = desc.info.video;
  $('file-meta').textContent = [
    v ? `${v.displayWidth}×${v.displayHeight}` : 'Audio',
    v ? `${Math.round(v.fps * 100) / 100} fps` : null,
    formatLength(desc.info.duration),
    formatBytes(desc.size),
  ].filter(Boolean).join(' · ');
}

/** Nothing open in the editor (the list is empty, or nothing in it can be opened). */
function clearEditor() {
  stopPreview();
  video.pause();
  clearTimeout(loadTimer);
  active = null;
  S.video = null;
  S.ready = false;
  S.edit = null;
  history.undo = [];
  history.redo = [];
  video.removeAttribute('src');
  video.load();
  hideOverlay();
  document.title = 'Video Trimmer';
  document.body.classList.add('no-video');
  render();
}

async function removeItem(item) {
  if (!item) return;
  if (S.exporting) {
    toast('You can remove videos once the export has finished.');
    return;
  }
  const edited = (item === active ? history.undo.length : item.undo.length) > 0;
  if (edited && !selfTestMode && !confirm(`Remove “${item.name}” from the list?\n\nThe cuts you made to it will be lost.`)) return;
  const i = items.indexOf(item);
  if (i < 0) return;
  items.splice(i, 1);
  if (item.desc) vt.closeVideo(item.desc.id);
  if (item === active) {
    active = null;
    const next = [...items.slice(i), ...items.slice(0, i).reverse()].find((it) => it.status === 'ready');
    if (next) activate(next);
    else clearEditor();
  }
  document.body.classList.toggle('no-items', !items.length);
  renderClips();
  setupExportOptions();
  renderExportPanel();
}

/** The previous (-1) or next (+1) video in the list that can be opened. */
function stepVideo(dir) {
  if (!items.length) return;
  const i = Math.max(0, items.indexOf(active));
  for (let k = 1; k < items.length; k++) {
    const it = items[(i + dir * k + items.length * k) % items.length];
    if (it.status === 'ready') {
      activate(it);
      return;
    }
  }
}

// ---------------------------------------------------------------- the video list

/** What a video's edit keeps: { kept, total, parts, untouched }. */
function editSummary(item) {
  const edit = item === active ? S.edit : item.edit;
  const total = item.desc?.info.duration ?? 0;
  if (!edit) return { kept: total, total, parts: 1, untouched: true };
  const ranges = M.keptRanges(edit);
  return { kept: M.totalLength(ranges), total: edit.duration, parts: ranges.length, untouched: M.isUntouched(edit) };
}

function renderClips() {
  const list = $('clip-list');
  $('clip-count').textContent = items.length ? String(items.length) : '';
  const nodes = items.map((item) => {
    let li = list.querySelector(`[data-key="${item.key}"]`);
    if (!li) {
      li = el('li', { class: 'clip', dataset: { key: item.key } },
        el('div', { class: 'poster' }),
        el('div', { class: 'info' }, el('div', { class: 'name' }), el('div', { class: 'meta' })));
      const remove = el('button', { class: 'remove', title: 'Remove from the list' }, icon('close'));
      remove.addEventListener('click', (ev) => {
        ev.stopPropagation();
        removeItem(item);
      });
      li.append(remove);
      li.addEventListener('click', () => activate(item));
    }
    li.classList.toggle('active', item === active);
    li.classList.toggle('error', item.status === 'error');
    li.title = item.status === 'error' ? `${item.path}\n${item.error}` : item.path;
    li.querySelector('.name').textContent = item.name;

    const poster = li.querySelector('.poster');
    const want = item.status === 'loading' ? 'spinner' : item.poster ? item.poster : item.desc && !item.desc.info.video ? 'music' : 'film';
    if (poster.dataset.show !== want) {
      poster.dataset.show = want;
      if (want === 'spinner') poster.replaceChildren(el('div', { class: 'spinner' }));
      else if (want === 'music' || want === 'film') poster.replaceChildren(icon(want));
      else poster.replaceChildren(el('img', { src: want, alt: '', draggable: 'false' }));
    }

    const meta = li.querySelector('.meta');
    meta.classList.remove('trimmed', 'exporting');
    if (item === exportingItem()) {
      meta.textContent = `Exporting… ${ex.filePct}%`; // this video's own progress
      meta.classList.add('exporting');
    } else if (item.status === 'loading') meta.textContent = 'Opening…';
    else if (item.status === 'error') meta.textContent = 'Can’t be opened';
    else {
      const sum = editSummary(item);
      if (sum.untouched) meta.textContent = `${formatLength(sum.total)} · not trimmed`;
      else if (!sum.parts) meta.textContent = 'Everything removed';
      else {
        meta.textContent = `${formatLength(sum.kept)} / ${formatLength(sum.total)}${sum.parts > 1 ? ` · ${sum.parts} parts` : ''}`;
        meta.title = `${formatLength(sum.kept)} kept of ${formatLength(sum.total)}${sum.parts > 1 ? `, in ${sum.parts} parts joined together` : ''}`;
        meta.classList.add('trimmed');
      }
    }

    li.querySelector('.badge')?.remove();
    if (item.result) {
      const badge = el('span', { class: `badge${item.result.ok ? '' : ' err'}`, title: item.result.ok ? `Exported: ${item.result.output}` : `Export failed: ${item.result.error}` },
        icon(item.result.ok ? 'check' : 'close'));
      li.append(badge);
    }
    return li;
  });
  list.replaceChildren(...nodes);
}

let loadTimer = null;
function playDirect() {
  showOverlay({ text: 'Loading…' });
  attachSource(S.video.url);
  clearTimeout(loadTimer);
  loadTimer = setTimeout(() => {
    if (!S.ready && !S.usingProxy) useProxy();
  }, 15000);
}

function attachSource(url) {
  S.expectedSrc = new URL(url).href;
  video.src = url;
  video.muted = settings.muted;
  video.load();
}

function onMetadata() {
  if (!S.video || video.currentSrc !== S.expectedSrc || S.ready) return;
  clearTimeout(loadTimer);
  if (S.video.info.video && !video.videoWidth && !S.usingProxy) {
    useProxy(); // the file opened but the picture can't be decoded here
    return;
  }
  const probed = S.video.info.duration;
  const own = video.duration;
  const dur = !S.usingProxy && Number.isFinite(own) && own > 0 && Math.abs(own - probed) < 1.5 ? own : probed;
  // A video opened before keeps its cuts, zoom and playhead.
  S.edit = active?.edit ?? M.createEdit(dur);
  if (active) active.edit = S.edit;
  S.view = active?.view ?? { start: 0, len: S.edit.duration };
  S.ready = true;
  hideOverlay();
  video.currentTime = active?.time ?? 0;
  render();
}

function onVideoError() {
  if (!S.video || !video.getAttribute('src') || video.currentSrc !== S.expectedSrc) return;
  clearTimeout(loadTimer);
  if (!S.usingProxy) useProxy();
  else showOverlay({ text: 'This video can’t be previewed.', sub: 'ffmpeg could not make a preview copy of it.', error: true });
}

async function useProxy() {
  if (S.usingProxy || !S.video) return;
  S.usingProxy = true;
  clearTimeout(loadTimer);
  const id = S.video.id;
  video.removeAttribute('src');
  video.load();
  showOverlay({
    text: 'Preparing a preview…',
    sub: 'This format can’t be played directly, so a small preview copy is being made. Your export still uses the original file at full quality.',
    progress: 0,
  });
  try {
    const url = await vt.proxy(id);
    const owner = items.find((it) => it.desc?.id === id);
    if (owner) owner.proxyUrl = url; // switching back to it later needs no new copy
    if (S.video?.id === id) attachSource(url);
  } catch (err) {
    if (S.video?.id === id) showOverlay({ text: 'This video can’t be previewed.', sub: err.message, error: true });
  }
}

function showOverlay({ text, sub = '', progress = null, error = false }) {
  $('overlay').hidden = false;
  $('overlay').querySelector('.overlay-card').classList.toggle('error', error);
  $('ov-spinner').hidden = error;
  $('ov-text').textContent = text;
  $('ov-sub').textContent = sub;
  $('ov-progress').hidden = progress === null;
  if (progress !== null) $('ov-bar').style.width = `${Math.round(progress * 100)}%`;
}
function hideOverlay() {
  $('overlay').hidden = true;
}

// ================================================================ editing with undo

function commit(change) {
  if (!S.ready) return false;
  const before = S.edit;
  const after = change(before);
  if (after === before) return false;
  history.undo.push(before);
  if (history.undo.length > 300) history.undo.shift();
  history.redo = [];
  S.edit = after;
  render();
  return true;
}

function undo() {
  if (!S.ready || !history.undo.length) return;
  history.redo.push(S.edit);
  S.edit = history.undo.pop();
  render();
}
function redo() {
  if (!S.ready || !history.redo.length) return;
  history.undo.push(S.edit);
  S.edit = history.redo.pop();
  render();
}

function markIn() {
  if (!commit((e) => M.setIn(e, frameStart(now())))) {
    if (S.ready && now() >= S.edit.outPoint) toast('The start has to be before the end.');
  }
}
function markOut() {
  if (!commit((e) => M.setOut(e, frameEnd(now())))) {
    if (S.ready && now() <= S.edit.inPoint) toast('The end has to be after the start.');
  }
}
function split() {
  if (!S.ready) return;
  if (!commit((e) => M.splitAt(e, frameStart(now())))) toast('Move the playhead a little further from the edge of a section to split here.');
}
function currentSegment() {
  return S.ready ? M.segmentIndexAt(S.edit, now()) : -1;
}
function toggleRemoveCurrent() {
  if (!S.ready) return;
  if (S.edit.segments.length === 1) {
    toast('First split the video: press S where the unwanted part starts, and again where it ends.');
    return;
  }
  toggleRemove(currentSegment());
}
function toggleRemove(index) {
  const wasRemoved = S.edit.segments[index]?.removed;
  commit((e) => M.toggleRemoved(e, index));
  if (!wasRemoved && !M.keptRanges(S.edit).length) toast('Everything is removed now. Undo or restore a section to export.');
}

// ================================================================ playback & preview

function seek(t) {
  if (!S.ready) return;
  video.currentTime = clamp(t, 0, duration());
  renderPlayhead();
}
function stepFrames(n) {
  if (!S.ready) return;
  video.pause();
  const frame = Math.floor(now() * S.fps + 1e-3) + n;
  seek(frame / S.fps + 1e-4);
}
function togglePlay() {
  if (!S.ready) return;
  if (video.paused) {
    if (now() >= duration() - 0.01) seek(0);
    video.play();
  } else video.pause();
}

/** Plays only the kept parts, jumping over removed ones. */
function togglePreview() {
  if (!S.ready) return;
  if (S.previewing) {
    stopPreview();
    video.pause();
    return;
  }
  const ranges = M.keptRanges(S.edit);
  if (!ranges.length) {
    toast('Nothing to preview: every part is removed.');
    return;
  }
  const t = now();
  const inside = ranges.some((r) => t >= r.start - 0.001 && t < r.end - 0.05);
  if (!inside) seek(ranges[0].start);
  S.previewing = true;
  render();
  video.play();
}
function stopPreview() {
  if (!S.previewing) return;
  S.previewing = false;
  render();
}
function previewTick() {
  const ranges = M.keptRanges(S.edit);
  const t = now();
  const eps = 0.5 / S.fps;
  if (ranges.some((r) => t >= r.start - eps && t < r.end - eps)) return;
  const next = ranges.find((r) => r.start > t - eps);
  if (next) video.currentTime = next.start;
  else {
    video.pause();
    const last = ranges[ranges.length - 1];
    if (last) video.currentTime = last.end - 0.5 / S.fps;
    stopPreview();
  }
}

let raf = 0;
function loop() {
  if (S.previewing && !video.paused) previewTick();
  renderPlayhead();
  followPlayhead();
  raf = video.paused ? 0 : requestAnimationFrame(loop);
}
video.addEventListener('play', () => {
  setIcon($('btn-play'), 'pause');
  if (!raf) raf = requestAnimationFrame(loop);
});
video.addEventListener('pause', () => {
  setIcon($('btn-play'), 'play');
  renderPlayhead();
});
video.addEventListener('ended', () => stopPreview());
video.addEventListener('seeked', () => renderPlayhead());
video.addEventListener('timeupdate', () => {
  if (video.paused) renderPlayhead();
});
video.addEventListener('loadedmetadata', onMetadata);
video.addEventListener('error', onVideoError);

function toggleMute() {
  settings.muted = !settings.muted;
  video.muted = settings.muted;
  setIcon($('btn-mute'), settings.muted ? 'mute' : 'volume');
  saveSettings();
}

// ================================================================ timeline geometry & zoom

const track = $('track');
const lane = $('lane');
let laneW = 1;
const xOf = (t) => ((t - S.view.start) / S.view.len) * laneW;
const tOf = (x) => S.view.start + (x / laneW) * S.view.len;
const minViewLen = () => Math.min(duration(), Math.max(0.5, 24 / S.fps));

function setView(start, len) {
  const dur = duration();
  len = clamp(len, minViewLen(), dur);
  start = clamp(start, 0, dur - len);
  if (start === S.view.start && len === S.view.len) return;
  S.view = { start, len };
  renderTimeline();
  syncZoomSlider();
}
function zoomAround(t, factor, anchorFrac) {
  const len = clamp(S.view.len * factor, minViewLen(), duration());
  const frac = anchorFrac ?? (t - S.view.start) / S.view.len;
  setView(t - frac * len, len);
}
function zoomBy(factor) {
  const t = now();
  const visible = t >= S.view.start && t <= S.view.start + S.view.len;
  zoomAround(visible ? t : S.view.start + S.view.len / 2, factor);
}
function zoomFit() {
  setView(0, duration());
}
function syncZoomSlider() {
  const dur = duration();
  const min = minViewLen();
  if (!dur || dur <= min) {
    $('zoom').value = 0;
    return;
  }
  $('zoom').value = Math.round((Math.log(dur / S.view.len) / Math.log(dur / min)) * 1000);
}
$('zoom').addEventListener('input', () => {
  if (!S.ready) return;
  const dur = duration();
  const len = dur * Math.pow(minViewLen() / dur, $('zoom').value / 1000);
  const t = now();
  const visible = t >= S.view.start && t <= S.view.start + S.view.len;
  zoomAround(visible ? t : S.view.start + S.view.len / 2, len / S.view.len);
});

/** Keeps the playhead on screen while playing a zoomed-in timeline. */
function followPlayhead() {
  if (!S.ready || S.gesture || video.paused || S.view.len >= duration()) return;
  const t = now();
  if (t > S.view.start + S.view.len * 0.97 || t < S.view.start) setView(t - S.view.len * 0.05, S.view.len);
}

// ================================================================ rendering

function render() {
  renderTimeline();
  renderSidebar();
  renderToolbar();
  renderClips();
}

function renderToolbar() {
  const ready = S.ready;
  for (const id of ['btn-go-start', 'btn-prev-frame', 'btn-play', 'btn-next-frame', 'btn-go-end', 'btn-mark-in',
    'btn-split', 'btn-mark-out', 'btn-preview', 'btn-zoom-in', 'btn-zoom-out']) {
    $(id).disabled = !ready;
  }
  $('btn-undo').disabled = !ready || !history.undo.length;
  $('btn-redo').disabled = !ready || !history.redo.length;
  $('btn-undo').title = `Undo (${modKey()}${isMac() ? '' : '+'}Z)`;
  $('btn-redo').title = isMac() ? 'Redo (⇧⌘Z)' : 'Redo (Ctrl+Y)';
  $('btn-preview').classList.toggle('active', S.previewing);
  setIcon($('btn-preview'), S.previewing ? 'stop' : 'preview');
  $('btn-preview').querySelector('span').textContent = S.previewing ? 'Stop preview' : 'Preview result';
  $('preview-badge').hidden = !S.previewing;
  $('tc-total').textContent = formatTime(duration());
  renderRemoveButton();
}

let lastCurrent = -2;
function renderRemoveButton() {
  const i = currentSegment();
  const seg = S.ready ? S.edit.segments[i] : null;
  const btn = $('btn-remove');
  const restoring = Boolean(seg?.removed);
  btn.classList.toggle('restore', restoring);
  btn.disabled = !S.ready || S.edit.segments.length < 2;
  btn.title = btn.disabled
    ? 'Split the video first (S), then remove the section under the playhead'
    : 'Remove or restore the section under the playhead (Delete)';
  setIcon(btn, restoring ? 'restore' : 'trash');
  btn.querySelector('span').textContent = restoring ? 'Restore' : 'Remove';
}

function renderPlayhead() {
  const t = now();
  $('tc-current').textContent = formatTime(t);
  if (!S.ready) return;
  const x = xOf(t);
  const ph = $('playhead');
  ph.style.transform = `translateX(${x}px)`;
  ph.hidden = x < -1 || x > laneW + 1;
  const cur = currentSegment();
  if (cur !== lastCurrent) {
    lastCurrent = cur;
    for (const node of $('segs').children) node.classList.toggle('current', Number(node.dataset.index) === cur);
    for (const node of $('section-list').children) node.classList.toggle('current', Number(node.dataset.index) === cur);
    renderRemoveButton();
  }
}

function renderTimeline() {
  laneW = Math.max(1, track.clientWidth);
  if (!S.ready) {
    $('segs').replaceChildren();
    $('splits').replaceChildren();
    $('thumbs').replaceChildren();
    for (const id of ['dim-left', 'dim-right', 'sel-frame', 'handle-in', 'handle-out', 'playhead']) $(id).hidden = true;
    $('scrollbar').classList.add('full');
    drawRuler();
    return;
  }
  drawRuler();
  renderSegments();
  renderTrim();
  renderSplits();
  renderThumbs();
  renderScrollbar();
  lastCurrent = -2;
  renderPlayhead();
}

function renderSegments() {
  const segs = S.edit.segments;
  const holder = $('segs');
  holder.classList.toggle('multi', segs.length > 1);
  const nodes = [];
  segs.forEach((s, i) => {
    const x1 = xOf(s.start);
    const x2 = xOf(s.end);
    if (x2 < 0 || x1 > laneW) return;
    const node = el('div', { class: `seg${s.removed ? ' removed' : ''}`, dataset: { index: i } });
    node.style.left = `${x1}px`;
    node.style.width = `${x2 - x1}px`;
    if (s.removed && x2 - x1 > 90) node.append(el('span', { class: 'tag' }, icon('trash'), 'Removed'));
    nodes.push(node);
  });
  holder.replaceChildren(...nodes);
}

function renderTrim() {
  const xi = xOf(S.edit.inPoint);
  const xo = xOf(S.edit.outPoint);
  const dl = $('dim-left');
  const dr = $('dim-right');
  dl.hidden = xi <= 0;
  dl.style.left = '0px';
  dl.style.width = `${clamp(xi, 0, laneW)}px`;
  dr.hidden = xo >= laneW;
  dr.style.left = `${clamp(xo, 0, laneW)}px`;
  dr.style.width = `${laneW - clamp(xo, 0, laneW)}px`;

  const inVisible = xi >= -0.5 && xi <= laneW + 0.5;
  const outVisible = xo >= -0.5 && xo <= laneW + 0.5;
  const hi = $('handle-in');
  const ho = $('handle-out');
  hi.hidden = !inVisible;
  ho.hidden = !outVisible;
  hi.style.left = `${xi - HANDLE_W}px`;
  ho.style.left = `${xo}px`;

  const frame = $('sel-frame');
  const left = xi < 0 ? 0 : xi - HANDLE_W;
  const right = xo > laneW ? laneW : xo + HANDLE_W;
  frame.hidden = xo < 0 || xi > laneW;
  frame.style.left = `${left}px`;
  frame.style.width = `${Math.max(0, right - left)}px`;
}

function renderSplits() {
  const nodes = [];
  S.edit.segments.forEach((s, i) => {
    if (i === 0) return;
    const x = xOf(s.start);
    if (x < -2 || x > laneW + 2) return;
    const node = el('div', { class: 'split', dataset: { drag: 'split', index: i }, title: 'Drag to move this split · double-click to remove it' });
    node.style.left = `${x}px`;
    nodes.push(node);
  });
  $('splits').replaceChildren(...nodes);
}

function renderScrollbar() {
  const dur = duration();
  const bar = $('scrollbar');
  const full = S.view.len >= dur - 1e-6;
  bar.classList.toggle('full', full);
  if (full) return;
  const w = bar.clientWidth;
  const thumbW = Math.max(24, (S.view.len / dur) * w);
  const left = (S.view.start / (dur - S.view.len)) * (w - thumbW);
  const thumb = $('scroll-thumb');
  thumb.style.width = `${thumbW}px`;
  thumb.style.left = `${left}px`;
}

// ---------------------------------------------------------------- ruler

const STEPS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400];
let rulerKey = '';
function drawRuler() {
  const canvas = $('ruler');
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, canvas.clientWidth);
  const h = canvas.clientHeight || 24;
  const key = `${w}|${dpr}|${S.ready ? `${S.view.start}|${S.view.len}` : '-'}`;
  if (key === rulerKey) return;
  rulerKey = key;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#121215';
  ctx.fillRect(0, 0, w, h);
  if (!S.ready) return;

  const spp = S.view.len / w;
  const step = STEPS.find((s) => s / spp >= 86) ?? STEPS[STEPS.length - 1];
  const divisions = [1, 2, 5, 10, 15, 30, 60, 300, 600, 3600].includes(step) || step < 1 ? 5 : 4;
  const minor = step / divisions;
  ctx.font = '500 10.5px ui-monospace, "SF Mono", Menlo, Consolas, monospace';
  ctx.textBaseline = 'top';
  const first = Math.floor(S.view.start / minor);
  const last = Math.ceil((S.view.start + S.view.len) / minor);
  for (let i = first; i <= last; i++) {
    const t = i * minor;
    const x = Math.round(xOf(t)) + 0.5;
    if (x < -1 || x > w + 1) continue;
    const major = i % divisions === 0;
    ctx.strokeStyle = major ? 'rgba(255,255,255,.45)' : 'rgba(255,255,255,.16)';
    ctx.beginPath();
    ctx.moveTo(x, h);
    ctx.lineTo(x, h - (major ? 10 : 5));
    ctx.stroke();
    if (major && x + 4 < w - 20) {
      ctx.fillStyle = 'rgba(255,255,255,.62)';
      ctx.fillText(rulerLabel(t, step), x + 4, 4);
    }
  }
}
function rulerLabel(t, step) {
  t = Math.max(0, t);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  let sec = s.toFixed(decimals);
  if (Number(sec) >= 60) sec = (59.99).toFixed(decimals);
  sec = sec.padStart(decimals ? 3 + decimals : 2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// ---------------------------------------------------------------- thumbnails

let thumbCache = new Map(); // "time" → data URL (the open video's)
let cachedTimes = []; // sorted
let thumbsWanted = new Set();
let thumbTimer = null;
let thumbGen = 0;

function resetThumbs() {
  thumbCache.clear();
  cachedTimes = [];
  thumbsWanted.clear();
  thumbGen++;
  vt.cancelThumbs();
  $('thumbs').replaceChildren();
}

function nearestCached(t) {
  if (!cachedTimes.length) return null;
  let lo = 0;
  let hi = cachedTimes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cachedTimes[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  const a = cachedTimes[lo];
  const b = cachedTimes[Math.max(0, lo - 1)];
  return thumbCache.get(String(Math.abs(a - t) < Math.abs(b - t) ? a : b));
}

function renderThumbs() {
  const info = S.video?.info.video;
  const holder = $('thumbs');
  if (!info) {
    holder.replaceChildren();
    return;
  }
  const h = track.clientHeight;
  const aspect = info.displayWidth && info.displayHeight ? info.displayWidth / info.displayHeight : 16 / 9;
  const tileW = clamp(Math.round(h * aspect), 40, 180);
  const tileDur = (tileW * S.view.len) / laneW;
  const first = Math.floor(S.view.start / tileDur);
  const last = Math.ceil((S.view.start + S.view.len) / tileDur);
  const missing = [];
  const imgs = [...holder.children];
  let used = 0;
  for (let k = first; k < last; k++) {
    const t0 = k * tileDur;
    if (t0 >= duration()) break;
    const center = Math.round(Math.min(duration() - 0.1, t0 + tileDur / 2) * 100) / 100;
    const key = String(Math.max(0, center));
    let img = imgs[used];
    if (!img) {
      img = el('img', { alt: '', draggable: 'false', decoding: 'async' });
      holder.append(img);
    }
    used++;
    img.style.left = `${xOf(t0)}px`;
    img.style.width = `${tileW}px`;
    const src = thumbCache.get(key) || nearestCached(center) || '';
    if (img.getAttribute('src') !== src) {
      if (src) img.src = src;
      else img.removeAttribute('src');
    }
    img.style.visibility = src ? 'visible' : 'hidden';
    if (!thumbCache.has(key)) missing.push(Number(key));
  }
  for (let i = imgs.length - 1; i >= used; i--) imgs[i].remove();

  const wanted = new Set(missing);
  const same = wanted.size === thumbsWanted.size && missing.every((t) => thumbsWanted.has(t));
  if (!same) {
    thumbsWanted = wanted;
    clearTimeout(thumbTimer);
    thumbTimer = setTimeout(() => requestThumbs(missing), 140);
  }
}

async function requestThumbs(times) {
  const gen = ++thumbGen;
  const id = S.video?.id;
  if (!id) return;
  await vt.cancelThumbs();
  const height = Math.round(track.clientHeight * Math.min(2, window.devicePixelRatio || 1));
  // middle of the screen first, then outwards
  const mid = S.view.start + S.view.len / 2;
  const order = [...times].sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid));
  for (const t of order) {
    vt.thumb(id, t, height).then((url) => {
      if (!url || S.video?.id !== id) return;
      const key = String(t);
      if (!thumbCache.has(key)) {
        thumbCache.set(key, url);
        const i = cachedTimes.findIndex((x) => x > t);
        cachedTimes.splice(i < 0 ? cachedTimes.length : i, 0, t);
      }
      if (gen === thumbGen) scheduleThumbRender();
    });
  }
}
let thumbRaf = 0;
function scheduleThumbRender() {
  if (thumbRaf) return;
  thumbRaf = requestAnimationFrame(() => {
    thumbRaf = 0;
    if (S.ready) renderThumbs();
  });
}

// ---------------------------------------------------------------- sidebar

function renderSidebar() {
  const ready = S.ready;
  for (const id of ['in-start', 'in-end', 'btn-start-here', 'btn-end-here']) $(id).disabled = !ready;
  if (!ready) {
    $('in-start').value = '';
    $('in-end').value = '';
    $('sel-length').textContent = '–';
    $('section-list').replaceChildren();
    $('section-count').textContent = '';
    renderExportPanel();
    return;
  }
  const e = S.edit;
  if (document.activeElement !== $('in-start')) $('in-start').value = formatTime(e.inPoint);
  if (document.activeElement !== $('in-end')) $('in-end').value = formatTime(e.outPoint);
  $('sel-length').textContent = formatTime(e.outPoint - e.inPoint);

  const multi = e.segments.length > 1;
  $('sections-help').hidden = multi && e.segments.some((s) => s.removed);
  $('section-count').textContent = multi ? `${e.segments.length} sections` : '';
  const cur = currentSegment();
  const items = multi
    ? e.segments.map((s, i) => {
      const outside = s.end <= e.inPoint + 1e-6 || s.start >= e.outPoint - 1e-6;
      const btn = el('button', { class: `row-btn ${s.removed ? 'restore' : 'remove'}`, title: s.removed ? 'Restore this section' : 'Remove this section' },
        icon(s.removed ? 'restore' : 'trash'));
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleRemove(i);
      });
      return el('li', {
        class: `${s.removed ? 'removed' : ''}${outside ? ' outside' : ''}${i === cur ? ' current' : ''}`,
        dataset: { index: i },
        title: outside ? 'Outside the start/end, so not exported anyway' : '',
        onclick: () => {
          seek(s.start + Math.min(0.5 / S.fps, (s.end - s.start) / 2));
          ensureVisible(s.start, s.end);
        },
      },
      el('span', { class: 'num' }, String(i + 1)),
      el('div', {}, el('span', { class: 'range' }, `${shortTime(s.start)} – ${shortTime(s.end)}`),
        el('span', { class: 'len' }, s.removed ? `Removed · ${formatLength(s.end - s.start)}` : formatLength(s.end - s.start))),
      btn);
    })
    : [];
  $('section-list').replaceChildren(...items);
  renderExportPanel();
}

function ensureVisible(a, b) {
  if (a >= S.view.start && b <= S.view.start + S.view.len) return;
  if (b - a > S.view.len) setView(a - (b - a) * 0.05, (b - a) * 1.1);
  else setView(a - (S.view.len - (b - a)) / 2, S.view.len);
}

function commitTimeInput(input, which) {
  if (!S.ready) return;
  const t = parseTime(input.value);
  if (t === null || t < 0 || t > duration() + 0.0005) {
    input.classList.remove('invalid');
    void input.offsetWidth;
    input.classList.add('invalid');
    toast(t === null ? 'Type a time like 1:23.5 or 83.5' : `The video is ${formatTime(duration())} long.`);
    input.value = formatTime(which === 'in' ? S.edit.inPoint : S.edit.outPoint);
    return;
  }
  const before = S.edit;
  commit((e) => (which === 'in' ? M.setIn(e, Math.min(t, duration())) : M.setOut(e, Math.min(t, duration()))));
  if (S.edit === before) {
    toast(which === 'in' ? 'The start has to be before the end.' : 'The end has to be after the start.');
  }
  const value = which === 'in' ? S.edit.inPoint : S.edit.outPoint;
  input.value = formatTime(value);
  seek(which === 'in' ? value : Math.max(S.edit.inPoint, value - 0.5 / S.fps));
  ensureVisible(value, value);
}
for (const [id, which] of [['in-start', 'in'], ['in-end', 'out']]) {
  const input = $(id);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') {
      input.value = formatTime(which === 'in' ? S.edit?.inPoint ?? 0 : S.edit?.outPoint ?? 0);
      input.blur();
    }
  });
  input.addEventListener('change', () => commitTimeInput(input, which));
  input.addEventListener('focus', () => input.select());
}

// ---------------------------------------------------------------- export panel

function setupExportOptions() {
  const info = S.video?.info ?? { video: { displayWidth: 0, displayHeight: 0 }, audio: [] };
  // The settings apply to every video in the list ("Export all").
  const anyVideo = Boolean(info.video) || items.some((it) => it.desc?.info.video);
  const fmt = $('sel-format');
  const formats = Object.entries(FORMATS).filter(([, f]) => (anyVideo ? true : f.codecs.length === 0));
  fmt.replaceChildren(...formats.map(([key, f]) => el('option', { value: key }, f.label)));
  if (!formats.some(([key]) => key === settings.format)) settings.format = formats[0][0];
  fmt.value = settings.format;

  $('sel-quality').replaceChildren(...Object.entries(QUALITIES).map(([k, label]) => el('option', { value: k }, label)));
  $('sel-quality').value = settings.quality;

  const shortSide = (v) => (v ? Math.min(v.displayWidth, v.displayHeight) : 0);
  const short = Math.max(shortSide(info.video), ...items.map((it) => shortSide(it.desc?.info.video)));
  const sizes = RESOLUTIONS.filter((r) => r < short);
  $('sel-res').replaceChildren(
    el('option', { value: '0' }, info.video?.displayWidth ? `Original (${info.video.displayWidth}×${info.video.displayHeight})` : 'Original'),
    ...sizes.map((r) => el('option', { value: String(r) }, `${r}p`)),
  );
  $('sel-res').value = sizes.includes(Number(settings.resolution)) ? String(settings.resolution) : '0';
  fillCodecs();
}

function fillCodecs() {
  const f = FORMATS[settings.format];
  $('sel-codec').replaceChildren(...f.codecs.map((c) => el('option', { value: c }, CODEC_LABELS[c])));
  if (f.codecs.length) $('sel-codec').value = f.codecs.includes(settings.codec) ? settings.codec : f.codecs[0];
}

function exportChoice() {
  const f = FORMATS[settings.format];
  return {
    mode: settings.mode,
    format: settings.format,
    codec: f.codecs.includes(settings.codec) ? settings.codec : f.codecs[0],
    quality: settings.quality,
    resolution: Number($('sel-res').value) || 0,
    includeAudio: settings.includeAudio,
  };
}

/**
 * The export choice for one video. TV recordings and DVD files can't be cut
 * losslessly without the sound drifting, so "Fast" becomes Precise for them.
 */
function modeFor(desc, choice) {
  if (choice.mode !== 'fast' || canCutLosslessly(desc.info)) return choice;
  return { ...choice, mode: 'precise' };
}

function renderExportPanel() {
  const info = S.video?.info;
  const fast = settings.mode === 'fast';
  for (const b of $('mode-toggle').children) {
    const on = b.dataset.mode === settings.mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  }
  const lossless = !S.video || canCutLosslessly(S.video.info);
  $('mode-help').textContent = fast
    ? lossless
      ? 'Copies the original video without re-encoding: very quick and no quality loss. Each cut moves to the nearest keyframe, so a part can start up to a few seconds earlier than you set.'
      : 'This video is a TV or DVD recording, which can’t be cut losslessly without the sound drifting from the picture. It will be exported precisely (re-encoded) with the settings below.'
    : 'Cuts exactly on the frames you chose. The video is re-encoded, which takes a little longer.';
  $('precise-options').hidden = fast && lossless;
  $('fast-options').hidden = !fast || !lossless;
  if (S.video) $('fast-format').textContent = `Same as the original (.${S.video.ext})`;

  const f = FORMATS[settings.format];
  const choice = S.video ? exportChoice() : null;
  $('field-codec').hidden = f.codecs.length < 2;
  $('field-res').hidden = !f.codecs.length;
  const hasAudio = Boolean(info?.audio.length);
  $('field-audio').hidden = !f.codecs.length;
  $('chk-audio').checked = hasAudio && settings.includeAudio;
  $('chk-audio').disabled = !hasAudio;
  $('field-audio').classList.toggle('disabled', !hasAudio);
  $('field-audio').title = hasAudio ? '' : 'This video has no sound';

  const hdr = info?.video?.hdr && !fast && f.codecs.length;
  $('hdr-note').hidden = !hdr;
  if (hdr) {
    $('hdr-note').textContent = choice.codec === 'hevc'
      ? 'This is an HDR video. H.265 keeps its HDR colours.'
      : 'This is an HDR video (e.g. from an iPhone). It will be converted to normal colours so it looks right everywhere. Choose H.265 to keep HDR.';
  }

  const ranges = S.ready ? M.keptRanges(S.edit) : [];
  $('out-length').textContent = S.ready ? formatTime(M.totalLength(ranges)) : '–';
  $('out-parts').textContent = !S.ready
    ? ''
    : !ranges.length
      ? 'Everything is removed'
      : ranges.length === 1
        ? M.isUntouched(S.edit) ? 'The whole video' : 'One continuous part'
        : `${ranges.length} parts joined together`;
  $('btn-export').disabled = !S.ready || !ranges.length || S.exporting;

  // Several videos: "Export all" next to "Export this video".
  const multi = items.length > 1;
  const ready = items.filter((it) => it.status === 'ready');
  $('btn-export').classList.toggle('primary', !multi);
  $('btn-export').querySelector('span').textContent = multi ? 'Export this video' : 'Export video';
  $('btn-export-all').hidden = !multi;
  $('btn-export-all').disabled = S.exporting || !ready.some((it) => editSummary(it).parts > 0);
  $('btn-export-all').querySelector('span').textContent = `Export all ${ready.length} videos`;
  $('all-summary').hidden = !multi;
  if (multi) {
    const total = ready.reduce((sum, it) => sum + editSummary(it).kept, 0);
    const loading = items.filter((it) => it.status === 'loading').length;
    $('all-summary').textContent = `${formatTime(total)} in total${loading ? ` · ${loading} still opening` : ''}`;
  }
}

$('mode-toggle').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (!b) return;
  settings.mode = b.dataset.mode;
  saveSettings();
  renderExportPanel();
});
$('sel-format').addEventListener('change', () => {
  settings.format = $('sel-format').value;
  fillCodecs();
  saveSettings();
  renderExportPanel();
});
$('sel-codec').addEventListener('change', () => {
  settings.codec = $('sel-codec').value;
  saveSettings();
  renderExportPanel();
});
$('sel-quality').addEventListener('change', () => {
  settings.quality = $('sel-quality').value;
  saveSettings();
});
$('sel-res').addEventListener('change', () => {
  settings.resolution = Number($('sel-res').value);
  saveSettings();
});
$('chk-audio').addEventListener('change', () => {
  settings.includeAudio = $('chk-audio').checked;
  saveSettings();
});
for (const s of document.querySelectorAll('select')) s.addEventListener('change', () => s.blur());

// ================================================================ export

async function doExport() {
  if (S.exporting) {
    toast('An export is already running.');
    return;
  }
  if (!S.ready) return;
  const ranges = M.keptRanges(S.edit);
  if (!ranges.length) {
    toast('Everything is removed. Restore a section first.');
    return;
  }
  video.pause();
  stopPreview();
  const choice = modeFor(S.video, exportChoice());
  const ext = choice.mode === 'fast' ? S.video.ext : FORMATS[choice.format].ext;
  const base = S.video.name.replace(/\.[^.]+$/, '');
  const output = await vt.chooseOutput({ defaultName: `${base} (trimmed).${ext}`, ext, sourcePath: S.video.path });
  if (!output) return;

  const item = active; // the video being exported, even if another is opened meanwhile
  S.exporting = true;
  single = { item, output, started: performance.now() };
  startExportUi('Exporting…', fileName(output));
  render();
  showExportModal('running', { output });
  let result;
  try {
    result = await vt.startExport({ id: item.desc.id, output, ranges, ...choice });
  } catch (err) {
    result = { ok: false, error: err.message };
  }
  S.exporting = false;
  single = null;
  if (item && !result.cancelled) item.result = result.ok ? { ok: true, output: result.output } : { ok: false, error: result.error };
  render();
  if (result.cancelled) {
    hideModal();
    endExportUi(null);
  } else if (result.ok) {
    showExportModal('done', result);
    endExportUi({ ok: true, title: 'Your video is ready', sub: `${fileName(result.output)} · ${formatBytes(result.size)}`, reveal: () => vt.reveal(result.output) });
  } else {
    showExportModal('error', result);
    endExportUi({ ok: false, title: 'The export didn’t work', sub: (result.error || '').split('\n').pop() });
  }
}

// ---------------------------------------------------------------- hiding the progress window

function exportingItem() {
  if (!S.exporting) return null;
  return batch ? batch.jobs[batch.index]?.item ?? null : single?.item ?? null;
}

function startExportUi(title, sub) {
  Object.assign(ex, { hidden: false, outcome: null, pct: 0, filePct: 0, eta: 'Starting…', title, sub });
  renderBgPanel();
}

/** Hides the progress window; the export carries on and shows its progress in the sidebar. */
function hideExportWindow() {
  if (!S.exporting) return;
  ex.hidden = true;
  hideModal();
  renderBgPanel();
}

function showExportWindow() {
  ex.hidden = false;
  $('modal').hidden = false;
  renderBgPanel();
}

/**
 * The export ended. Shown in the progress window as before, unless that was
 * hidden: then nothing pops up; the result waits in the sidebar instead.
 */
function endExportUi(outcome) {
  if (ex.hidden && outcome) {
    hideModal(); // keep the summary ready for "Details"
    ex.outcome = outcome;
    toast(outcome.title, outcome.ok ? '' : 'error');
  } else {
    ex.outcome = null;
  }
  ex.hidden = false;
  renderBgPanel();
}

function cancelRunningExport() {
  if (batch) batch.cancelled = true;
  vt.cancelExport();
}

function etaText(elapsed, fraction) {
  if (!(fraction > 0.02 && elapsed > 1.5)) return 'Starting…';
  const left = (elapsed * (1 - fraction)) / fraction;
  return left < 60 ? `About ${Math.max(1, Math.round(left))} s left` : `About ${Math.round(left / 60)} min left`;
}

let clipsTimer = 0;
function showExportProgress(fraction, startedAt, fileFraction = fraction) {
  ex.pct = Math.floor(fraction * 100);
  ex.filePct = Math.floor(fileFraction * 100);
  ex.eta = etaText((performance.now() - startedAt) / 1000, fraction);
  renderBgPanel();
  if (!clipsTimer) {
    clipsTimer = setTimeout(() => {
      clipsTimer = 0;
      renderClips();
    }, 400);
  }
}

function renderBgPanel() {
  const panel = $('bg-export');
  const running = S.exporting && ex.hidden;
  const outcome = !S.exporting ? ex.outcome : null;
  panel.hidden = !running && !outcome;
  if (panel.hidden) return;
  panel.classList.toggle('ok', Boolean(outcome?.ok));
  panel.classList.toggle('err', Boolean(outcome && !outcome.ok));
  const iconBox = $('bg-icon');
  const want = running ? 'spin' : outcome.ok ? 'check' : 'alert';
  if (iconBox.dataset.show !== want) {
    iconBox.dataset.show = want;
    iconBox.replaceChildren(running ? el('div', { class: 'spinner' }) : icon(want));
  }
  $('bg-title').textContent = running ? ex.title : outcome.title;
  $('bg-sub').textContent = running ? ex.sub : outcome.sub || '';
  $('bg-sub').title = $('bg-sub').textContent;
  $('bg-running').hidden = !running;
  if (running) {
    $('bg-bar').style.width = `${ex.pct}%`;
    $('bg-percent').textContent = `${ex.pct}%`;
    $('bg-eta').textContent = ex.eta;
  }
  $('bg-show').hidden = !running;
  $('bg-cancel').hidden = !running;
  $('bg-close').hidden = running;
  $('bg-reveal').hidden = running || !outcome.reveal;
  $('bg-reveal').textContent = isMac() ? 'Show in Finder' : 'Show in folder';
  $('bg-details').hidden = running;
}

$('bg-show').addEventListener('click', showExportWindow);
$('bg-cancel').addEventListener('click', cancelRunningExport);
$('bg-reveal').addEventListener('click', () => ex.outcome?.reveal?.());
$('bg-details').addEventListener('click', () => {
  $('modal').hidden = false;
});
$('bg-close').addEventListener('click', () => {
  ex.outcome = null;
  renderBgPanel();
});
// Clicking outside the progress window hides it (the export keeps going).
$('modal').addEventListener('click', (e) => {
  if (e.target === $('modal') && S.exporting) hideExportWindow();
});

let exportStarted = 0;
function showExportModal(state, data = {}) {
  const modal = $('modal');
  if (!(ex.hidden && state === 'running')) modal.hidden = false;
  const iconBox = $('m-icon');
  const actions = $('m-actions');
  $('m-error').hidden = true;
  $('m-list').hidden = true;
  $('m-progress').hidden = state !== 'running';
  $('m-meta').hidden = state !== 'running';
  if (state === 'running') {
    exportStarted = performance.now();
    iconBox.className = 'modal-icon';
    iconBox.replaceChildren(el('div', { class: 'spinner' }));
    $('m-title').textContent = 'Exporting…';
    $('m-text').textContent = fileName(data.output);
    $('m-bar').style.width = '0%';
    $('m-percent').textContent = '0%';
    $('m-eta').textContent = 'Starting…';
    actions.replaceChildren(
      el('button', { class: 'btn', onclick: hideExportWindow, title: 'Keep working while it exports (Esc)' }, 'Hide'),
      el('button', { class: 'btn', onclick: cancelRunningExport }, 'Cancel'),
    );
  } else if (state === 'done') {
    iconBox.className = 'modal-icon ok';
    iconBox.replaceChildren(icon('check'));
    $('m-title').textContent = 'Your video is ready';
    $('m-text').textContent = `${fileName(data.output)} · ${formatBytes(data.size)} · took ${formatLength(data.seconds)}`;
    const revealLabel = isMac() ? 'Show in Finder' : 'Show in folder';
    actions.replaceChildren(
      el('button', { class: 'btn', onclick: () => vt.reveal(data.output) }, revealLabel),
      el('button', { class: 'btn', onclick: () => vt.openPath(data.output) }, 'Play it'),
      el('button', { class: 'btn primary', onclick: hideModal }, 'Done'),
    );
    actions.lastChild.focus();
  } else {
    iconBox.className = 'modal-icon err';
    iconBox.replaceChildren(icon('alert'));
    $('m-title').textContent = 'The export didn’t work';
    $('m-text').textContent = settings.mode === 'fast'
      ? 'Fast mode can fail with some files. Try Precise mode instead.'
      : 'ffmpeg reported this:';
    $('m-error').hidden = false;
    $('m-error').textContent = data.error || 'Unknown error';
    actions.replaceChildren(el('button', { class: 'btn primary', onclick: hideModal }, 'Close'));
    actions.lastChild.focus();
  }
}
function hideModal() {
  $('modal').hidden = true;
}

// ================================================================ export all

/**
 * Exports every video in the list, one after another, into one folder
 * with the current export settings. Nothing is overwritten: names get a
 * number when taken. One video failing doesn't stop the others.
 */
async function exportAll({ folder: given } = {}) {
  if (S.exporting) {
    toast('An export is already running.');
    return;
  }
  stash();
  const ready = items.filter((it) => it.status === 'ready');
  const jobs = ready.map((item) => {
    const edit = item.edit ?? M.createEdit(item.desc.info.duration); // never opened: the whole video
    const ranges = M.keptRanges(edit);
    return { item, ranges, length: M.totalLength(ranges) };
  });
  const todo = jobs.filter((j) => j.ranges.length);
  const skipped = jobs.filter((j) => !j.ranges.length);
  if (!todo.length) {
    toast('Every video has everything removed. Restore a section first.');
    return;
  }
  const notOpened = todo.filter((j) => !j.item.edit).length;
  if (!selfTestMode && (skipped.length || notOpened)) {
    const lines = [];
    if (skipped.length) lines.push(`${skipped.length} video${skipped.length > 1 ? 's have' : ' has'} everything removed and will be skipped.`);
    if (notOpened) lines.push(`${notOpened} video${notOpened > 1 ? 's were' : ' was'} never opened and will be exported whole.`);
    if (!confirm(`Export ${todo.length} video${todo.length > 1 ? 's' : ''}?

${lines.join('\n')}`)) return;
  }
  const first = todo[0].item.path;
  const folder = given ?? (await vt.chooseFolder(first.slice(0, Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\')))));
  if (!folder) return;

  video.pause();
  stopPreview();
  const choice = exportChoice();
  S.exporting = true;
  batch = { folder, jobs: todo, index: 0, done: 0, total: todo.reduce((s, j) => s + j.length, 0) || 1, results: [], cancelled: false, started: performance.now() };
  startExportUi(`Exporting 1 of ${todo.length}…`, todo[0].item.name);
  render();
  showBatchModal('running');
  for (let n = 0; n < todo.length && !batch.cancelled; n++) {
    const job = todo[n];
    batch.index = n;
    batch.fileProgress = 0;
    const own = modeFor(job.item.desc, choice);
    const ext = own.mode === 'fast' ? job.item.desc.ext : FORMATS[own.format].ext;
    let result;
    try {
      const output = await vt.exportTarget(folder, exportName(job.item.desc.name, ext));
      job.output = output;
      ex.filePct = 0;
      ex.title = `Exporting ${n + 1} of ${todo.length}…`;
      ex.sub = job.item.name;
      showBatchModal('running');
      result = await vt.startExport({ id: job.item.desc.id, output, ranges: job.ranges, ...own });
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    if (result.cancelled) {
      batch.cancelled = true;
      break;
    }
    job.result = result;
    job.item.result = result.ok ? { ok: true, output: result.output } : { ok: false, error: result.error };
    batch.results.push({ job, ...result });
    batch.done += job.length;
    renderClips();
  }
  S.exporting = false;
  render();
  showBatchModal('done');
  const b = batch;
  lastBatch = b;
  batch = null;
  const ok = b.results.filter((r) => r.ok).length;
  const failed = b.results.length - ok;
  endExportUi({
    ok: !failed && !b.cancelled,
    title: b.cancelled ? `Stopped: ${ok} of ${b.jobs.length} exported` : failed ? `${ok} of ${b.jobs.length} videos exported` : `${ok} video${ok === 1 ? '' : 's'} exported`,
    sub: failed ? `${failed} didn’t work. See Details.` : `Saved in ${b.folder}`,
    reveal: ok ? () => vt.openPath(b.folder) : null,
  });
  renderClips();
}
let lastBatch = null;

const fileName = (p) => p.split(/[\\/]/).pop();

function showBatchModal(state) {
  const b = batch;
  const running = state === 'running';
  if (!(ex.hidden && running)) $('modal').hidden = false;
  $('m-error').hidden = true;
  $('m-progress').hidden = !running;
  $('m-meta').hidden = !running;
  const iconBox = $('m-icon');
  const actions = $('m-actions');
  const count = b.jobs.length;

  // One row per video: done, failed, running now, or waiting.
  $('m-list').hidden = false;
  $('m-list').replaceChildren(...b.jobs.map((job, n) => {
    const r = job.result;
    const cls = r ? (r.ok ? 'ok' : 'err') : running && n === b.index ? 'now' : 'wait';
    const detail = r
      ? r.ok ? `${fileName(r.output)} · ${formatBytes(r.size)}` : (r.error || 'Failed').split('\n').pop()
      : running && n === b.index ? 'Exporting…' : b.cancelled ? 'Not exported' : 'Waiting';
    return el('li', { class: cls }, icon(cls === 'ok' ? 'check' : cls === 'err' ? 'alert' : cls === 'now' ? 'export' : 'film'),
      el('div', { class: 't' }, el('div', { class: 'n' }, job.item.name), el('div', { class: 'd' }, detail)));
  }));

  if (running) {
    iconBox.className = 'modal-icon';
    iconBox.replaceChildren(el('div', { class: 'spinner' }));
    $('m-title').textContent = `Exporting ${b.index + 1} of ${count}…`;
    $('m-text').textContent = `Into ${b.folder}`;
    actions.replaceChildren(
      el('button', { class: 'btn', onclick: hideExportWindow, title: 'Keep working while it exports (Esc)' }, 'Hide'),
      el('button', { class: 'btn', onclick: cancelRunningExport }, 'Cancel'),
    );
    updateBatchProgress();
    return;
  }
  const ok = b.results.filter((r) => r.ok).length;
  const failed = b.results.filter((r) => !r.ok).length;
  iconBox.className = `modal-icon ${failed || b.cancelled ? 'err' : 'ok'}`;
  iconBox.replaceChildren(icon(failed || b.cancelled ? 'alert' : 'check'));
  $('m-title').textContent = b.cancelled
    ? `Stopped: ${ok} of ${count} exported`
    : failed ? `${ok} of ${count} videos exported` : count === 1 ? 'Your video is ready' : `All ${count} videos are ready`;
  const took = formatLength((performance.now() - b.started) / 1000);
  $('m-text').textContent = failed
    ? `${failed} didn’t work (see below). Try Precise mode for those. Took ${took}.`
    : `Saved in ${b.folder} · took ${took}`;
  const revealLabel = isMac() ? 'Show in Finder' : 'Show in folder';
  actions.replaceChildren(
    el('button', { class: 'btn', onclick: () => vt.openPath(b.folder) }, revealLabel),
    el('button', { class: 'btn primary', onclick: hideModal }, 'Done'),
  );
  actions.lastChild.focus();
}

function updateBatchProgress() {
  const b = batch;
  if (!b) return;
  const job = b.jobs[b.index];
  const overall = Math.min(1, (b.done + (b.fileProgress || 0) * (job?.length || 0)) / b.total);
  const pct = Math.floor(overall * 100);
  $('m-bar').style.width = `${pct}%`;
  $('m-percent').textContent = `${pct}% of all`;
  $('m-eta').textContent = etaText((performance.now() - b.started) / 1000, overall);
  showExportProgress(overall, b.started, b.fileProgress || 0);
}

vt.on('export:progress', ({ progress }) => {
  if (batch) {
    batch.fileProgress = progress;
    updateBatchProgress();
    return;
  }
  const pct = Math.floor(progress * 100);
  $('m-bar').style.width = `${pct}%`;
  $('m-percent').textContent = `${pct}%`;
  $('m-eta').textContent = etaText((performance.now() - exportStarted) / 1000, progress);
  showExportProgress(progress, exportStarted);
});
vt.on('proxy:progress', ({ id, progress }) => {
  if (S.video?.id === id && !S.ready) {
    $('ov-progress').hidden = false;
    $('ov-bar').style.width = `${Math.round(progress * 100)}%`;
  }
});

// ================================================================ timeline pointer handling

function laneX(e) {
  return e.clientX - track.getBoundingClientRect().left;
}

lane.addEventListener('pointerdown', (e) => {
  if (!S.ready || e.button !== 0) return;
  const target = e.target.closest('[data-drag]');
  const kind = target?.dataset.drag || 'scrub';
  e.preventDefault();
  lane.setPointerCapture(e.pointerId);
  S.gesture = { kind, index: Number(target?.dataset.index), before: S.edit, wasPlaying: !video.paused };
  if (kind !== 'scrub') video.pause();
  applyGesture(e);
});
lane.addEventListener('pointermove', (e) => {
  showHover(e);
  if (S.gesture) applyGesture(e);
});
lane.addEventListener('pointerleave', () => $('hover-line').classList.remove('show'));
const endGesture = () => {
  const g = S.gesture;
  if (!g) return;
  S.gesture = null;
  if (S.edit !== g.before) {
    history.undo.push(g.before);
    history.redo = [];
  }
  render();
};
lane.addEventListener('pointerup', endGesture);
lane.addEventListener('pointercancel', endGesture);

function applyGesture(e) {
  const g = S.gesture;
  const x = clamp(laneX(e), 0, laneW);
  const t = clamp(tOf(x), 0, duration());
  if (g.kind === 'scrub') {
    seek(t);
    return;
  }
  const ft = snapFrame(t);
  if (g.kind === 'in') {
    S.edit = M.setIn(S.edit, ft);
    seek(S.edit.inPoint);
  } else if (g.kind === 'out') {
    S.edit = M.setOut(S.edit, ft);
    seek(Math.max(S.edit.inPoint, S.edit.outPoint - 0.5 / S.fps));
  } else if (g.kind === 'split') {
    S.edit = M.moveSplit(S.edit, g.index, ft);
    seek(S.edit.segments[g.index].start);
  }
  renderTimeline();
  renderSidebar();
}

lane.addEventListener('dblclick', (e) => {
  const target = e.target.closest('[data-drag="split"]');
  if (target) commit((ed) => M.removeSplit(ed, Number(target.dataset.index)));
});

function showHover(e) {
  if (!S.ready) return;
  const x = laneX(e);
  const line = $('hover-line');
  if (x < 0 || x > laneW) {
    line.classList.remove('show');
    return;
  }
  line.classList.add('show');
  line.classList.toggle('flip', x > laneW - 110);
  line.style.transform = `translateX(${x}px)`;
  $('hover-time').textContent = formatTime(tOf(x));
}

lane.addEventListener('wheel', (e) => {
  if (!S.ready) return;
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) {
    const x = clamp(laneX(e), 0, laneW);
    zoomAround(tOf(x), Math.exp(e.deltaY * 0.01), x / laneW);
  } else {
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    setView(S.view.start + (delta / laneW) * S.view.len, S.view.len);
  }
}, { passive: false });

// scrollbar dragging
$('scroll-thumb').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  e.stopPropagation();
  const thumb = $('scroll-thumb');
  thumb.setPointerCapture(e.pointerId);
  const startX = e.clientX;
  const startView = S.view.start;
  const barW = $('scrollbar').clientWidth - thumb.clientWidth;
  const move = (ev) => {
    const dx = ev.clientX - startX;
    setView(startView + (dx / Math.max(1, barW)) * (duration() - S.view.len), S.view.len);
  };
  const up = () => {
    thumb.removeEventListener('pointermove', move);
    thumb.removeEventListener('pointerup', up);
  };
  thumb.addEventListener('pointermove', move);
  thumb.addEventListener('pointerup', up);
});
$('scrollbar').addEventListener('pointerdown', (e) => {
  if (e.target !== $('scrollbar') || !S.ready) return;
  const r = $('scrollbar').getBoundingClientRect();
  const frac = (e.clientX - r.left) / r.width;
  setView(frac * duration() - S.view.len / 2, S.view.len);
});

new ResizeObserver(() => {
  rulerKey = '';
  renderTimeline();
}).observe(track);

// ================================================================ buttons

const on = (id, fn) => $(id).addEventListener('click', fn);
on('btn-open', chooseAndOpen);
on('btn-choose', chooseAndOpen);
on('btn-play', togglePlay);
on('btn-go-start', () => seek(0));
on('btn-go-end', () => seek(duration()));
on('btn-prev-frame', () => stepFrames(-1));
on('btn-next-frame', () => stepFrames(1));
on('btn-mark-in', markIn);
on('btn-mark-out', markOut);
on('btn-start-here', markIn);
on('btn-end-here', markOut);
on('btn-split', split);
on('btn-remove', toggleRemoveCurrent);
on('btn-undo', undo);
on('btn-redo', redo);
on('btn-preview', togglePreview);
on('btn-mute', toggleMute);
on('btn-zoom-in', () => zoomBy(1 / 1.6));
on('btn-zoom-out', () => zoomBy(1.6));
on('btn-export', doExport);
on('btn-export-all', () => exportAll());
on('btn-add', chooseAndOpen);
on('btn-shortcuts', showShortcuts);
on('btn-close-shortcuts', () => ($('shortcuts').hidden = true));
$('shortcuts').addEventListener('click', (e) => {
  if (e.target === $('shortcuts')) $('shortcuts').hidden = true;
});
video.addEventListener('click', togglePlay);

// Clicked buttons shouldn't keep focus, or Space would press them again.
document.addEventListener('pointerup', () => {
  const a = document.activeElement;
  if (a && a.tagName === 'BUTTON') a.blur();
});

/** Moves the playhead to the previous/next start, end or split. */
function jumpEditPoint(dir) {
  if (!S.ready) return;
  const points = [0, S.edit.inPoint, S.edit.outPoint, duration(), ...S.edit.segments.slice(1).map((s) => s.start)]
    .sort((a, b) => a - b);
  const t = now();
  const target = dir > 0 ? points.find((p) => p > t + 0.002) : [...points].reverse().find((p) => p < t - 0.002);
  if (target !== undefined) {
    video.pause();
    seek(target);
    ensureVisible(target, target);
  }
}

// ================================================================ keyboard

const SHORTCUTS = () => [
  ['Play / pause', ['Space']],
  ['Preview the result', ['P']],
  ['One frame back / forward', ['←', '→']],
  ['One second back / forward', ['Shift', '← →']],
  ['Previous / next cut point', ['↑', '↓']],
  ['Go to beginning / end', ['Home', 'End']],
  ['Set start at playhead', ['I']],
  ['Set end at playhead', ['O']],
  ['Split at playhead', ['S']],
  ['Remove / restore section', ['Delete']],
  ['Undo', isMac() ? ['⌘', 'Z'] : ['Ctrl', 'Z']],
  ['Redo', isMac() ? ['⇧', '⌘', 'Z'] : ['Ctrl', 'Y']],
  ['Zoom timeline in / out', ['+', '−']],
  ['Show whole timeline', isMac() ? ['⌘', '0'] : ['Ctrl', '0']],
  ['Mute', ['M']],
  ['Add videos', isMac() ? ['⌘', 'O'] : ['Ctrl', 'O']],
  ['Previous / next video', isMac() ? ['⌘', '↑ ↓'] : ['Ctrl', '↑ ↓']],
  ['Remove video from the list', isMac() ? ['⌘', '⌫'] : ['Ctrl', 'Backspace']],
  ['Export this video', isMac() ? ['⌘', 'E'] : ['Ctrl', 'E']],
  ['Export all videos', isMac() ? ['⇧', '⌘', 'E'] : ['Ctrl', 'Shift', 'E']],
  ['Zoom with the mouse', [isMac() ? '⌘' : 'Ctrl', 'scroll']],
];
function showShortcuts() {
  $('shortcut-grid').replaceChildren(...SHORTCUTS().map(([label, keys]) =>
    el('div', { class: 'sc' }, el('span', {}, label), el('span', { class: 'keys' }, ...keys.map((k) => el('kbd', {}, k))))));
  $('shortcuts').hidden = false;
}

document.addEventListener('keydown', (e) => {
  if (!$('shortcuts').hidden) {
    if (e.key === 'Escape' || e.key === 'Enter') $('shortcuts').hidden = true;
    return;
  }
  if (!$('modal').hidden) {
    if (e.key === 'Escape') S.exporting ? hideExportWindow() : hideModal();
    return;
  }
  const tag = e.target.tagName;
  if (tag === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  if (tag === 'SELECT' || e.metaKey || e.ctrlKey || e.altKey) return;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (!S.ready) return;
  switch (key) {
    case ' ':
    case 'k': togglePlay(); break;
    case 'ArrowLeft': e.shiftKey ? (video.pause(), seek(now() - 1)) : stepFrames(-1); break;
    case 'ArrowRight': e.shiftKey ? (video.pause(), seek(now() + 1)) : stepFrames(1); break;
    case 'ArrowUp': jumpEditPoint(-1); break;
    case 'ArrowDown': jumpEditPoint(1); break;
    case 'Home': seek(0); break;
    case 'End': seek(duration()); break;
    case 'i':
    case '[': markIn(); break;
    case 'o':
    case ']': markOut(); break;
    case 's':
    case 'b': split(); break;
    case 'Delete':
    case 'Backspace':
    case 'x': toggleRemoveCurrent(); break;
    case 'p': togglePreview(); break;
    case 'm': toggleMute(); break;
    case '=':
    case '+': zoomBy(1 / 1.6); break;
    case '-':
    case '_': zoomBy(1.6); break;
    case 'Escape': if (S.previewing) togglePreview(); break;
    case '?': showShortcuts(); break;
    default: return;
  }
  e.preventDefault();
});

// ================================================================ menu, drag & drop, start

vt.on('menu', (action) => {
  const typing = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName) && document.activeElement.type !== 'range';
  switch (action) {
    case 'open': chooseAndOpen(); break;
    case 'export': doExport(); break;
    case 'export-all': if (items.length > 1) exportAll(); else doExport(); break;
    case 'prev-video': if (!typing) stepVideo(-1); break;
    case 'next-video': if (!typing) stepVideo(1); break;
    case 'remove-video': if (!typing) removeItem(active); break;
    case 'undo': typing ? document.execCommand('undo') : undo(); break;
    case 'redo': typing ? document.execCommand('redo') : redo(); break;
    case 'zoom-in': zoomBy(1 / 1.6); break;
    case 'zoom-out': zoomBy(1.6); break;
    case 'zoom-fit': zoomFit(); break;
    case 'shortcuts': showShortcuts(); break;
    default:
  }
});
vt.on('open-file', (file) => addVideos([file]));

// Screen-sharing badge (top bar): green while screen sharing, recordings and
// screenshots leave the window out, red while they show it. Click to switch.
const captureBtn = $('btn-capture');
let hiddenFromCapture = true;
function showCapture(hidden) {
  hiddenFromCapture = hidden;
  captureBtn.classList.toggle('off', !hidden);
  captureBtn.setAttribute('aria-pressed', String(hidden));
  captureBtn.setAttribute('aria-label', hidden ? 'Hidden from screen sharing' : 'Visible to screen sharing');
  captureBtn.title = hidden
    ? 'Hidden from screen sharing, recordings and screenshots. Click to show it.'
    : 'Visible to screen sharing, recordings and screenshots. Click to hide it.';
  captureBtn.querySelector('use').setAttribute('href', hidden ? '#i-shield-on' : '#i-shield-off');
}
captureBtn.addEventListener('click', () => {
  vt.setHideFromCapture(!hiddenFromCapture)
    .then(showCapture)
    .catch((err) => console.error('Could not change screen-sharing protection:', err.message));
});

// Window opacity (top bar). The main process applies it live and saves it on release.
const opacityInput = $('opacity');
function showOpacity(percent) {
  opacityInput.value = percent;
  $('opacity-value').textContent = `${percent}%`;
}
function sendOpacity(save) {
  const percent = clampOpacity(opacityInput.value);
  showOpacity(percent);
  vt.setOpacity(percent, save).catch((err) => console.error('Could not change opacity:', err.message));
}
opacityInput.min = MIN_OPACITY;
opacityInput.addEventListener('input', () => sendOpacity(false));
opacityInput.addEventListener('change', () => sendOpacity(true));

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove('dragging');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const paths = [...(e.dataTransfer?.files || [])].map((f) => vt.pathForFile(f)).filter(Boolean);
  if (paths.length) addVideos(paths);
});

S.platform = vt.platform;
document.body.classList.add(S.platform === 'darwin' ? 'mac' : 'win');
if (settings.muted) setIcon($('btn-mute'), 'mute');
document.body.classList.add('no-items');
setupExportOptions();
render();
vt.ready().then(({ files, opacity, hideFromCapture, selfTest }) => {
  showOpacity(clampOpacity(opacity));
  showCapture(hideFromCapture !== false);
  if (selfTest) runSelfTest({ ...selfTest, files });
  else if (files?.length) addVideos(files);
});

// For automated checks.
window.__vt = { S, M, items, addVideos, activate, removeItem, exportAll, seek, split, markIn, markOut, toggleRemoveCurrent, togglePreview, render };

// ================================================================ self-test (VT_SELFTEST)

/**
 * Adds every video in the test folder, trims each one (1 s off both ends;
 * every second video also loses its middle fifth), checks that switching
 * back keeps the cuts, removes one video, then exports all of them.
 */
async function runSelfTest({ out, files }) {
  selfTestMode = true;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => {
    const t0 = Date.now();
    while (!fn()) {
      if (Date.now() - t0 > ms) return false;
      await wait(100);
    }
    return true;
  };
  const report = { ok: true, steps: [] };
  const step = (name, pass, extra = {}) => {
    report.steps.push({ name, pass, ...extra });
    if (!pass) report.ok = false;
  };
  // The screen-sharing badge switches the setting both ways and shows it.
  const badge = () => ({ off: captureBtn.classList.contains('off'), icon: captureBtn.querySelector('use').getAttribute('href') });
  const startHidden = hiddenFromCapture;
  captureBtn.click();
  await until(() => hiddenFromCapture !== startHidden, 5000);
  const flipped = badge();
  captureBtn.click();
  await until(() => hiddenFromCapture === startHidden, 5000);
  step('screen-sharing badge', flipped.off === startHidden && badge().off === !startHidden
    && flipped.icon === (startHidden ? '#i-shield-off' : '#i-shield-on'), { startHidden, flipped, now: badge() });

  addVideos(files);
  await until(() => items.length && items.every((it) => it.status !== 'loading'), 120000);
  step('all videos added', items.length > 1 && items.every((it) => it.status === 'ready'), { count: items.length, names: items.map((it) => it.name) });

  const expected = new Map();
  for (const [n, item] of items.entries()) {
    activate(item);
    const ok = await until(() => S.ready && active === item, 60000);
    if (!ok) {
      step(`open ${item.name}`, false);
      continue;
    }
    const d = S.edit.duration;
    commit((e) => M.setIn(e, 1));
    commit((e) => M.setOut(e, d - 1));
    if (n % 2 === 1) {
      commit((e) => M.splitAt(e, d * 0.4));
      commit((e) => M.splitAt(e, d * 0.6));
      commit((e) => M.setRemoved(e, M.segmentIndexAt(e, d * 0.5), true));
    }
    expected.set(item, M.totalLength(M.keptRanges(S.edit)));
  }

  // Back to the first video: its cuts, and the second one's, must still be there.
  const [a, b2] = items;
  activate(a);
  await until(() => S.ready && active === a, 60000);
  step('switching back keeps the cuts', Math.abs(M.totalLength(M.keptRanges(S.edit)) - expected.get(a)) < 0.01 && history.undo.length === 2,
    { kept: M.totalLength(M.keptRanges(S.edit)), undo: history.undo.length });
  await vt.snapshot('editor');
  activate(b2);
  await until(() => S.ready && active === b2, 60000);
  await vt.snapshot('editor-second');
  activate(a);
  await until(() => S.ready && active === a, 60000);
  step('other video keeps its removed part', b2.edit && M.keptRanges(b2.edit).length === 2, { parts: b2.edit ? M.keptRanges(b2.edit).length : 0 });

  // Remove the last video from the list.
  const last = items[items.length - 1];
  await removeItem(last);
  step('remove a video', !items.includes(last) && items.length >= 2, { left: items.length });

  // Export all, quickly (Precise, MP4 H.264, smaller files), into the test folder.
  Object.assign(settings, { mode: 'precise', format: 'mp4', codec: 'h264', quality: 'small', resolution: 0, includeAudio: true });
  const exporting = exportAll({ folder: out });
  await until(() => batch && !$('modal').hidden, 20000);
  await vt.snapshot('exporting');

  // Hide the progress window and keep working while it exports.
  hideExportWindow();
  step('progress window hides, export carries on', $('modal').hidden && !$('bg-export').hidden && S.exporting);
  await wait(600);
  await vt.snapshot('exporting-hidden');
  const other = items.find((it) => it !== active && it.status === 'ready');
  activate(other);
  const switched = await until(() => S.ready && active === other, 60000);
  step('open another video during the export', switched, { stillExporting: S.exporting });
  await exporting;
  step('finishing while hidden pops nothing up; the result waits in the sidebar',
    $('modal').hidden && Boolean(ex.outcome) && !$('bg-export').hidden, { title: ex.outcome?.title });
  await vt.snapshot('done-hidden');
  $('bg-details').click();
  step('Details reopens the summary', !$('modal').hidden);
  await vt.snapshot('done');
  report.exports = (lastBatch?.results || []).map((r) => ({
    name: r.job.item.name, ok: r.ok, output: r.output, size: r.size, expected: Math.round(r.job.length * 1000) / 1000, error: r.error,
  }));
  step('export all', report.exports.length === items.length && report.exports.every((r) => r.ok), { exported: report.exports.length });
  vt.selfTestReport(report);
}
