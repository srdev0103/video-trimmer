// Video Trimmer — main process: window, menus, files and ffmpeg jobs.
// On macOS it has no Dock icon (LSUIElement): a menu bar icon shows the window
// or quits, and the app menu stays (unseen) for its keyboard shortcuts.
import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, shell, nativeImage, nativeTheme } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ff from './ffmpeg.js';
import { clampOpacity } from '../shared/opacity.js';
import { freeName } from '../shared/naming.js';
import { registerSchemePrivileges, handleProtocol, serveFile } from './media-protocol.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..', '..');
const isMac = process.platform === 'darwin';

const VIDEO_EXTENSIONS = [
  'mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'wmv', 'flv', 'mts', 'm2ts', 'ts', 'mpg', 'mpeg',
  '3gp', '3g2', 'ogv', 'mxf', 'vob', 'divx', 'asf', 'f4v', 'hevc', 'mp3', 'm4a', 'wav',
];

registerSchemePrivileges();

// VT_SELFTEST=<folder of videos> and VT_SELFTEST_OUT=<folder>: trim every
// video in a hidden window, export them all, print a JSON report and quit.
const selfTest = process.env.VT_SELFTEST ? { input: process.env.VT_SELFTEST, out: process.env.VT_SELFTEST_OUT || os.tmpdir() } : null;

const isFirstInstance = selfTest ? true : app.requestSingleInstanceLock();
if (!isFirstInstance) app.quit();

let win = null;
let tray = null;
let rendererReady = false;
let pendingFiles = selfTest ? [selfTest.input] : filesFromArgv(process.argv);
const videos = new Map(); // id → { path, info }
let exportJob = null; // { controller, output }
let proxyJob = null; // AbortController
const tempRoot = path.join(os.tmpdir(), `video-trimmer-${process.pid}`);

// ---------------------------------------------------------------- ffmpeg

function ffmpegPath() {
  if (process.env.VIDEO_TRIMMER_FFMPEG) return process.env.VIDEO_TRIMMER_FFMPEG;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const bundled = app.isPackaged
    ? path.join(process.resourcesPath, 'ffmpeg', exe)
    : path.join(appRoot, 'vendor', 'ffmpeg', `${process.platform}-${process.arch}`, exe);
  if (fs.existsSync(bundled)) return bundled;
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH || '').split(path.delimiter)]) {
    const candidate = path.join(dir, exe);
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  return exe;
}

// ---------------------------------------------------------------- settings

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const settings = { hideFromCapture: true, opacity: 100 };

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    if (typeof saved.hideFromCapture === 'boolean') settings.hideFromCapture = saved.hideFromCapture;
    if (typeof saved.opacity === 'number') settings.opacity = clampOpacity(saved.opacity);
  } catch {
    // first run, or an unreadable file: keep the defaults
  }
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
  } catch (err) {
    console.error('Could not save settings:', err.message);
  }
}

// Screen sharing, recordings and screenshots leave the window out; it stays on
// screen and works as usual for the person using it, and no other app is
// touched. macOS marks the window as not shareable; Windows 10 (2004) and 11
// exclude it from capture (older Windows shows a black box instead).
function setHideFromCapture(hide) {
  settings.hideFromCapture = hide;
  saveSettings();
  if (win && !win.isDestroyed()) win.setContentProtection(hide);
  return hide;
}

// The whole window, contents included, drawn see-through: the window's alpha on
// macOS, a layered window on Windows. Clicks and typing still go to the window,
// not to what shows through. Applied live while the slider moves; saved when
// it is let go.
function setOpacity(percent, save) {
  const level = clampOpacity(percent);
  if (win && !win.isDestroyed()) {
    const wasOpaque = win.getOpacity() >= 1;
    win.setOpacity(level / 100);
    // Windows restyles the window the first time it goes below 100%: apply the
    // screen-sharing setting again so it is sure to still hold.
    if (process.platform === 'win32' && wasOpaque && level < 100) win.setContentProtection(settings.hideFromCapture);
  }
  if (save) {
    settings.opacity = level;
    saveSettings();
  }
  return level;
}

// ---------------------------------------------------------------- window

function createWindow() {
  rendererReady = false;
  const snapSize = selfTest && /^(\d+)x(\d+)$/.exec(process.env.VT_SNAPSHOT_SIZE || ''); // self-test pictures at a given size
  win = new BrowserWindow({
    width: snapSize ? Number(snapSize[1]) : 1320,
    height: snapSize ? Number(snapSize[2]) : 860,
    minWidth: 760,
    minHeight: 520,
    show: false,
    title: 'Video Trimmer',
    backgroundColor: '#0f0f11',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 18, y: 18 } : undefined,
    autoHideMenuBar: true,
    opacity: settings.opacity / 100,
    webPreferences: {
      preload: path.join(here, '..', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      offscreen: Boolean(selfTest && process.env.VT_SNAPSHOT), // self-test pictures
    },
  });
  win.setContentProtection(settings.hideFromCapture); // before the window is first shown
  win.loadFile(path.join(appRoot, 'src', 'renderer', 'index.html'));
  if (!selfTest) win.once('ready-to-show', showWindow);
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('close', (e) => {
    if (!exportJob) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Keep Exporting', 'Stop and Quit'],
      defaultId: 0,
      cancelId: 0,
      message: 'An export is still running.',
      detail: 'If you quit now, the export stops and the unfinished file is deleted.',
    });
    if (choice === 0) e.preventDefault();
    else stopExport();
  });
  win.on('closed', () => {
    win = null;
  });
}

// Brings the window forward. Without a Dock icon on macOS the app has to
// make itself the active one, or the window would open behind others.
function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (isMac) app.focus({ steal: true });
}

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function buildMenu() {
  const menu = (action) => () => send('menu', action);
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Add Videos…', accelerator: 'CmdOrCtrl+O', click: menu('open') },
        { label: 'Export This Video…', accelerator: 'CmdOrCtrl+E', click: menu('export') },
        { label: 'Export All Videos…', accelerator: 'Shift+CmdOrCtrl+E', click: menu('export-all') },
        { type: 'separator' },
        { label: 'Previous Video', accelerator: 'CmdOrCtrl+Up', click: menu('prev-video') },
        { label: 'Next Video', accelerator: 'CmdOrCtrl+Down', click: menu('next-video') },
        { label: 'Remove Video from List', accelerator: 'CmdOrCtrl+Backspace', click: menu('remove-video') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: menu('undo') },
        { label: 'Redo', accelerator: isMac ? 'Shift+Cmd+Z' : 'Ctrl+Y', click: menu('redo') },
        ...(isMac ? [] : [{ label: 'Redo', accelerator: 'Ctrl+Shift+Z', click: menu('redo'), visible: false }]),
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Zoom Timeline In', accelerator: 'CmdOrCtrl+=', click: menu('zoom-in') },
        { label: 'Zoom Timeline Out', accelerator: 'CmdOrCtrl+-', click: menu('zoom-out') },
        { label: 'Show Whole Timeline', accelerator: 'CmdOrCtrl+0', click: menu('zoom-fit') },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }]),
      ],
    },
    ...(isMac ? [{ role: 'windowMenu' }] : []),
    {
      role: 'help',
      submenu: [{ label: 'Keyboard Shortcuts', accelerator: isMac ? 'Cmd+/' : 'Ctrl+/', click: menu('shortcuts') }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// macOS menu bar icon: the way back to the window, since there is no Dock icon.
function trayImage() {
  const image = nativeImage.createFromPath(path.join(appRoot, 'src', 'assets', 'trayTemplate.png'));
  image.setTemplateImage(true);
  return image;
}

function createTray() {
  tray = new Tray(trayImage());
  tray.setToolTip('Video Trimmer');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show Video Trimmer', click: showWindow },
    { label: 'Add Videos…', click: () => { showWindow(); send('menu', 'open'); } },
    { type: 'separator' },
    { label: 'Quit Video Trimmer', click: () => app.quit() },
  ]));
}

// ---------------------------------------------------------------- opening files from the OS

function isVideoFile(p) {
  try {
    return fs.statSync(p).isFile() && VIDEO_EXTENSIONS.includes(path.extname(p).slice(1).toLowerCase());
  } catch {
    return false;
  }
}

function filesFromArgv(argv) {
  return argv.slice(1).filter((a) => !a.startsWith('-') && isVideoFile(a));
}

function openFromOS(filePath) {
  if (rendererReady) send('open-file', filePath);
  else pendingFiles.push(filePath);
  if (win && rendererReady) showWindow();
}

app.on('open-file', (e, filePath) => {
  e.preventDefault();
  openFromOS(filePath);
});

app.on('second-instance', (_e, argv) => {
  const files = filesFromArgv(argv);
  if (files.length) files.forEach(openFromOS);
  else if (win) showWindow();
});

// ---------------------------------------------------------------- IPC

ipcMain.handle('app:ready', () => {
  rendererReady = true;
  const files = pendingFiles;
  pendingFiles = [];
  return {
    files,
    platform: process.platform,
    opacity: settings.opacity,
    hideFromCapture: settings.hideFromCapture,
    selfTest: selfTest ? { out: selfTest.out } : null,
  };
});

ipcMain.handle('window:opacity', (_e, percent, save) => setOpacity(percent, save === true));
ipcMain.handle('window:hide-from-capture', (_e, hide) => setHideFromCapture(hide === true));

ipcMain.handle('dialog:open', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Add videos',
    buttonLabel: 'Add',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Videos', extensions: VIDEO_EXTENSIONS },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  return result.canceled ? [] : result.filePaths;
});

// Dropped or opened paths → the video files among them (folders are
// searched a few levels deep), in natural order within each folder.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
async function videosIn(paths) {
  const out = [];
  async function walk(p, depth) {
    let st;
    try {
      st = await fs.promises.stat(p);
    } catch {
      return;
    }
    if (st.isFile()) {
      if (VIDEO_EXTENSIONS.includes(path.extname(p).slice(1).toLowerCase())) out.push(p);
      return;
    }
    if (!st.isDirectory() || depth > 3) return;
    let names = [];
    try {
      names = (await fs.promises.readdir(p)).filter((n) => !n.startsWith('.')).sort(collator.compare);
    } catch {
      return;
    }
    for (const n of names) {
      if (out.length >= 500) return;
      await walk(path.join(p, n), depth + 1);
    }
  }
  for (const p of paths) if (typeof p === 'string') await walk(p, 0);
  return [...new Set(out)];
}
ipcMain.handle('files:expand', (_e, paths) => videosIn(Array.isArray(paths) ? paths : []));

ipcMain.handle('dialog:folder', async (_e, defaultPath) => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Export all videos to…',
    buttonLabel: 'Export Here',
    defaultPath: typeof defaultPath === 'string' ? defaultPath : undefined,
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
});

// A file name in `folder` that doesn't exist yet: "Clip (trimmed).mp4",
// then "Clip (trimmed) 2.mp4"… Exporting never overwrites anything.
// `reserved`: names already picked for exports still waiting in the queue.
ipcMain.handle('export:target', (_e, folder, name, reserved) => {
  const taken = new Set((Array.isArray(reserved) ? reserved : []).map((p) => path.resolve(String(p)).toLowerCase()));
  return path.join(folder, freeName(path.basename(String(name)), (candidate) => {
    const full = path.join(folder, candidate);
    return fs.existsSync(full) || taken.has(path.resolve(full).toLowerCase());
  }));
});

ipcMain.handle('video:close', (_e, id) => {
  videos.delete(id);
});

// Self-test pictures (VT_SNAPSHOT=<folder>).
ipcMain.handle('selftest:snapshot', async (_e, name) => {
  const dir = selfTest && process.env.VT_SNAPSHOT;
  if (!dir || !/^[\w-]+$/.test(String(name))) return false;
  await new Promise((r) => setTimeout(r, 400));
  const image = await win.webContents.capturePage();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.png`), image.toPNG());
  return true;
});

ipcMain.on('selftest:report', (_e, report) => {
  if (!selfTest) return;
  const trayIcon = !isMac || !trayImage().isEmpty(); // the menu bar icon ships with the app
  const ok = !!report?.ok && trayIcon;
  process.stdout.write(`VT_SELFTEST ${JSON.stringify({ ...report, ok, trayIcon })}\n`);
  app.exit(ok ? 0 : 1);
});

ipcMain.handle('video:load', async (_e, filePath) => {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    throw new Error('That file no longer exists.');
  }
  if (!stat.isFile()) throw new Error('That is a folder, not a video file.');
  const info = await ff.probe(ffmpegPath(), filePath);
  if (!info.duration) throw new Error('Could not read how long this video is.');
  const id = crypto.randomUUID();
  videos.set(id, { path: filePath, info, size: stat.size, mtime: stat.mtimeMs });
  return {
    id,
    path: filePath,
    name: path.basename(filePath),
    ext: path.extname(filePath).slice(1).toLowerCase(),
    size: stat.size,
    info,
    url: serveFile(filePath),
    playable: ff.likelyPlayable(info),
  };
});

// A preview copy for formats the built-in player can't open. The export
// always uses the original file.
ipcMain.handle('video:proxy', async (_e, id) => {
  const v = videos.get(id);
  if (!v) throw new Error('This video is no longer open.');
  const key = crypto.createHash('sha1').update(`${v.path}|${v.size}|${v.mtime}`).digest('hex').slice(0, 16);
  const out = path.join(tempRoot, `preview-${key}.mp4`);
  if (!fs.existsSync(out)) {
    await fs.promises.mkdir(tempRoot, { recursive: true });
    proxyJob?.abort();
    const controller = new AbortController();
    proxyJob = controller;
    const part = path.join(tempRoot, `preview-${key}.part.mp4`);
    try {
      await ff.runFfmpeg(ffmpegPath(), ff.proxyArgs(v.path, part), {
        duration: v.info.duration,
        signal: controller.signal,
        onProgress: (p) => send('proxy:progress', { id, progress: p }),
      });
      await fs.promises.rename(part, out);
    } finally {
      if (proxyJob === controller) proxyJob = null;
      fs.rmSync(part, { force: true });
    }
  }
  return serveFile(out);
});

// Thumbnails: a small queue so scrolling the timeline doesn't start dozens of ffmpegs.
const thumbQueue = [];
let thumbsRunning = 0;

function pumpThumbs() {
  while (thumbsRunning < 3 && thumbQueue.length) {
    const job = thumbQueue.shift();
    const v = videos.get(job.id);
    if (!v || !v.info.video) {
      job.resolve(null);
      continue;
    }
    thumbsRunning++;
    ff.thumbnail(ffmpegPath(), v.path, job.time, job.height)
      .then((buf) => job.resolve(buf ? `data:image/jpeg;base64,${buf.toString('base64')}` : null))
      .catch(() => job.resolve(null))
      .finally(() => {
        thumbsRunning--;
        pumpThumbs();
      });
  }
}

function cancelThumbs() {
  while (thumbQueue.length) thumbQueue.shift().resolve(null);
}

ipcMain.handle('video:thumb', (_e, id, time, height) =>
  new Promise((resolve) => {
    thumbQueue.push({ id, time, height: Math.max(16, Math.min(480, Math.round(height))), resolve });
    pumpThumbs();
  }),
);

ipcMain.handle('video:thumbs-cancel', () => cancelThumbs());

ipcMain.handle('dialog:save', async (_e, { defaultName, ext, sourcePath }) => {
  const result = await dialog.showSaveDialog(win, {
    title: 'Export video',
    buttonLabel: 'Export',
    defaultPath: path.join(path.dirname(sourcePath), defaultName),
    filters: [{ name: `${ext.toUpperCase()} file`, extensions: [ext] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (result.canceled || !result.filePath) return null;
  let out = result.filePath;
  if (path.extname(out).toLowerCase() !== `.${ext}`) out += `.${ext}`;
  return out;
});

function sameFile(a, b) {
  try {
    const sa = fs.statSync(a, { bigint: true });
    const sb = fs.statSync(b, { bigint: true });
    return sa.ino === sb.ino && sa.dev === sb.dev;
  } catch {
    return false;
  }
}

function stopExport() {
  if (!exportJob) return;
  exportJob.controller.abort();
}

ipcMain.handle('export:start', async (_e, job) => {
  if (exportJob) return { ok: false, error: 'An export is already running.' };
  const v = videos.get(job.id);
  if (!v) return { ok: false, error: 'This video is no longer open.' };
  if (sameFile(job.output, v.path) || path.resolve(job.output).toLowerCase() === path.resolve(v.path).toLowerCase()) {
    return { ok: false, error: 'Choose a different file name. The export cannot replace the video it is cut from.' };
  }

  // Registered before anything is awaited, so a stop asked for right away still stops it.
  const controller = new AbortController();
  exportJob = { controller, output: job.output };
  const started = Date.now();
  // Blurred areas come as painted masks (PNG bytes); ffmpeg reads them from files.
  const masks = (Array.isArray(job.blurs) ? job.blurs : []).filter((b) => b?.mask instanceof Uint8Array && isPng(b.mask));
  const needsTemp = (job.mode === 'fast' && job.ranges.length > 1) || masks.length > 0;
  let tempDir = null;
  try {
    if (needsTemp) tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'video-trimmer-export-'));
    const blurs = [];
    for (const [i, b] of masks.entries()) {
      const file = path.join(tempDir, `blur-${i}.png`);
      await fs.promises.writeFile(file, b.mask);
      blurs.push({ mask: file, start: Number(b.start) || 0, end: Number(b.end) || 0, strength: String(b.strength) });
    }
    if (controller.signal.aborted) return { ok: false, cancelled: true };
    let plan;
    try {
      plan = ff.planExport({ ...job, blurs, input: v.path }, v.info, tempDir);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    await ff.runPlan(ffmpegPath(), plan, {
      signal: controller.signal,
      onProgress: (progress) => send('export:progress', { progress, elapsed: (Date.now() - started) / 1000 }),
    });
    const size = (await fs.promises.stat(job.output)).size;
    return { ok: true, output: job.output, size, seconds: (Date.now() - started) / 1000 };
  } catch (err) {
    await removeWithRetry(job.output);
    if (err.name === 'AbortError') return { ok: false, cancelled: true };
    return { ok: false, error: err.message };
  } finally {
    exportJob = null;
    if (tempDir) await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

const isPng = (bytes) => bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;

// Windows keeps a file locked for a moment after ffmpeg is killed.
async function removeWithRetry(file) {
  for (let i = 0; i < 10; i++) {
    try {
      await fs.promises.rm(file, { force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

ipcMain.handle('export:cancel', () => stopExport());
ipcMain.handle('shell:reveal', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('shell:open', (_e, p) => shell.openPath(p));

// ---------------------------------------------------------------- lifecycle

app.whenReady().then(() => {
  if (!isFirstInstance) return;
  if (selfTest) {
    setTimeout(() => {
      process.stdout.write('VT_SELFTEST {"ok":false,"error":"timed out"}\n');
      app.exit(1);
    }, 600000);
  }
  if (isMac) app.dock?.hide(); // LSUIElement already keeps it out of the Dock; this covers `npm start`
  nativeTheme.themeSource = 'dark';
  loadSettings();
  handleProtocol();
  buildMenu();
  createWindow();
  if (isMac && !selfTest) createTray();
});

app.on('window-all-closed', () => app.quit());
// Opened again from Finder, Spotlight or Launchpad while running: bring the window forward.
app.on('activate', () => {
  if (win && !selfTest) showWindow();
});

app.on('will-quit', () => {
  proxyJob?.abort();
  if (exportJob) {
    exportJob.controller.abort();
    try {
      fs.rmSync(exportJob.output, { force: true });
    } catch {
      // still locked; nothing more to do
    }
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
