// Draws the app icon and saves build/icon.png (1024×1024). electron-builder
// turns it into the Mac .icns and the Windows .ico.
//   npx electron scripts/make-icon.js
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'build', 'icon.png');

const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#34343f"/>
      <stop offset="1" stop-color="#141418"/>
    </linearGradient>
    <linearGradient id="clip" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#5d6bff"/>
      <stop offset="1" stop-color="#b05cff"/>
    </linearGradient>
    <filter id="shadow" x="-10%" y="-10%" width="120%" height="130%">
      <feDropShadow dx="0" dy="18" stdDeviation="22" flood-color="#000" flood-opacity=".45"/>
    </filter>
  </defs>
  <rect x="100" y="100" width="824" height="824" rx="186" fill="url(#bg)" filter="url(#shadow)"/>
  <rect x="101.5" y="101.5" width="821" height="821" rx="184.5" fill="none" stroke="#ffffff" stroke-opacity=".08" stroke-width="3"/>

  <!-- the clip, with thumbnail-like frames -->
  <rect x="262" y="372" width="500" height="280" fill="url(#clip)"/>
  <g fill="#000" fill-opacity=".16">
    <rect x="362" y="372" width="6" height="280"/>
    <rect x="462" y="372" width="6" height="280"/>
    <rect x="562" y="372" width="6" height="280"/>
    <rect x="662" y="372" width="6" height="280"/>
  </g>
  <!-- trimmed-away ends -->
  <rect x="150" y="392" width="64" height="240" rx="18" fill="#ffffff" fill-opacity=".1"/>
  <rect x="810" y="392" width="64" height="240" rx="18" fill="#ffffff" fill-opacity=".1"/>

  <!-- yellow trim frame and handles -->
  <path d="M242 352 h540 a28 28 0 0 1 28 28 v264 a28 28 0 0 1 -28 28 h-540 a28 28 0 0 1 -28 -28 v-264 a28 28 0 0 1 28 -28 z
           M262 374 v276 h500 v-276 z" fill="#ffc940" fill-rule="evenodd"/>
  <rect x="233" y="470" width="10" height="84" rx="5" fill="#1d1600" fill-opacity=".55"/>
  <rect x="781" y="470" width="10" height="84" rx="5" fill="#1d1600" fill-opacity=".55"/>

  <!-- play -->
  <path d="M470 446 v132 a8 8 0 0 0 12 7 l104 -66 a8 8 0 0 0 0 -14 l-104 -66 a8 8 0 0 0 -12 7 z" fill="#ffffff"/>
</svg>`;

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    frame: false,
    transparent: true,
    useContentSize: true,
    webPreferences: { offscreen: true },
  });
  win.webContents.setZoomFactor(1);
  const html = `<html><body style="margin:0;background:transparent">${svg}</body></html>`;
  await win.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
  await new Promise((r) => setTimeout(r, 300));
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 });
  const png = image.resize({ width: 1024, height: 1024, quality: 'best' }).toPNG();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, png);
  fs.writeFileSync(path.join(root, 'build', 'icon.svg'), svg.trim() + '\n');
  console.log(`wrote ${path.relative(root, out)} (${png.length} bytes)`);
  app.quit();
});
