// The only bridge between the window and the main process.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const EVENTS = new Set(['menu', 'open-file', 'export:progress', 'proxy:progress']);

const invoke = async (channel, ...args) => {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch (err) {
    // "Error invoking remote method 'x': Error: message" → "message"
    throw new Error(String(err.message).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, ''));
  }
};

contextBridge.exposeInMainWorld('vt', {
  platform: process.platform,
  ready: () => invoke('app:ready'),
  chooseVideos: () => invoke('dialog:open'),
  expand: (paths) => invoke('files:expand', paths),
  chooseFolder: (defaultPath) => invoke('dialog:folder', defaultPath),
  exportTarget: (folder, name, reserved) => invoke('export:target', folder, name, reserved),
  closeVideo: (id) => invoke('video:close', id),
  selfTestReport: (report) => ipcRenderer.send('selftest:report', report),
  snapshot: (name) => invoke('selftest:snapshot', name),
  load: (filePath) => invoke('video:load', filePath),
  proxy: (id) => invoke('video:proxy', id),
  thumb: (id, time, height) => invoke('video:thumb', id, time, height),
  cancelThumbs: () => invoke('video:thumbs-cancel'),
  chooseOutput: (options) => invoke('dialog:save', options),
  startExport: (job) => invoke('export:start', job),
  cancelExport: () => invoke('export:cancel'),
  reveal: (filePath) => invoke('shell:reveal', filePath),
  openPath: (filePath) => invoke('shell:open', filePath),
  setOpacity: (percent, save) => invoke('window:opacity', percent, save),
  setHideFromCapture: (hide) => invoke('window:hide-from-capture', hide),
  pathForFile: (file) => webUtils.getPathForFile(file),
  on: (channel, fn) => {
    if (!EVENTS.has(channel)) throw new Error(`Unknown event ${channel}`);
    const handler = (_e, ...args) => fn(...args);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
