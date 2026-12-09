// Video Trimmer — main process: window, menus, files and ffmpeg jobs.
import { app, BrowserWindow, Menu, dialog, ipcMain, shell, nativeTheme } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ff from './ffmpeg.js';
import { clampOpacity } from '../shared/opacity.js';
import { registerSchemePrivileges, handleProtocol, serveFile } from './media-protocol.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..', '..');
const isMac = process.platform === 'darwin';

const VIDEO_EXTENSIONS = [
  'mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'wmv', 'flv', 'mts', 'm2ts', 'ts', 'mpg', 'mpeg',
  '3gp', '3g2', 'ogv', 'mxf', 'vob', 'divx', 'asf', 'f4v', 'hevc', 'mp3', 'm4a', 'wav',
];

registerSchemePrivileges();

const isFirstInstance = app.requestSingleInstanceLock();
if (!isFirstInstance) app.quit();

let win = null;
let rendererReady = false;
let pendingFile = fileFromArgv(process.argv);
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
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1000,
    minHeight: 660,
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
    },
  });
  win.setContentProtection(settings.hideFromCapture); // before the window is first shown
  win.loadFile(path.join(appRoot, 'src', 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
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
        { label: 'Open Video…', accelerator: 'CmdOrCtrl+O', click: menu('open') },
        { label: 'Export…', accelerator: 'CmdOrCtrl+E', click: menu('export') },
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
        {
          label: 'Hide from Screen Sharing',
          type: 'checkbox',
          checked: settings.hideFromCapture,
          click: (item) => setHideFromCapture(item.checked),
        },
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

// ---------------------------------------------------------------- opening files from the OS

function isVideoFile(p) {
  try {
    return fs.statSync(p).isFile() && VIDEO_EXTENSIONS.includes(path.extname(p).slice(1).toLowerCase());
  } catch {
    return false;
  }
}

function fileFromArgv(argv) {
  return argv.slice(1).find((a) => !a.startsWith('-') && isVideoFile(a)) || null;
}

function openFromOS(filePath) {
  if (rendererReady) send('open-file', filePath);
  else pendingFile = filePath;
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
}

app.on('open-file', (e, filePath) => {
  e.preventDefault();
  openFromOS(filePath);
});

app.on('second-instance', (_e, argv) => {
  const f = fileFromArgv(argv);
  if (f) openFromOS(f);
  else if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

// ---------------------------------------------------------------- IPC

ipcMain.handle('app:ready', () => {
  rendererReady = true;
  const file = pendingFile;
  pendingFile = null;
  return { file, platform: process.platform, opacity: settings.opacity };
});

ipcMain.handle('window:opacity', (_e, percent, save) => setOpacity(percent, save === true));

ipcMain.handle('dialog:open', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Open a video',
    properties: ['openFile'],
    filters: [
      { name: 'Videos', extensions: VIDEO_EXTENSIONS },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  return result.canceled ? null : result.filePaths[0];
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
  cancelThumbs();
  proxyJob?.abort();
  videos.clear();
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

  const needsTemp = job.mode === 'fast' && job.ranges.length > 1;
  const tempDir = needsTemp ? await fs.promises.mkdtemp(path.join(os.tmpdir(), 'video-trimmer-export-')) : null;
  let plan;
  try {
    plan = ff.planExport({ ...job, input: v.path }, v.info, tempDir);
  } catch (err) {
    if (tempDir) await fs.promises.rm(tempDir, { recursive: true, force: true });
    return { ok: false, error: err.message };
  }

  const controller = new AbortController();
  exportJob = { controller, output: job.output };
  const started = Date.now();
  try {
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
  nativeTheme.themeSource = 'dark';
  loadSettings();
  handleProtocol();
  buildMenu();
  createWindow();
});

app.on('window-all-closed', () => app.quit());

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
