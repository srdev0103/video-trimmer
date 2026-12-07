#!/usr/bin/env node
// Downloads static ffmpeg builds into vendor/ffmpeg/<platform>-<arch>/.
//
//   node scripts/fetch-ffmpeg.js                    → this computer's platform only
//   node scripts/fetch-ffmpeg.js darwin-x64 darwin-arm64 win32-x64
//
// The builds come from the ffmpeg-static project's GitHub releases. Downloads
// resume after a dropped connection and are kept in .cache/ffmpeg. Each folder
// also gets the build's LICENSE and README, which ship inside the app.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const RELEASE = 'b6.1.1';
const BASE = `https://github.com/eugeneware/ffmpeg-static/releases/download/${RELEASE}`;
const SUPPORTED = ['darwin-x64', 'darwin-arm64', 'win32-x64'];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cacheDir = path.join(root, '.cache', 'ffmpeg');
const targets = process.argv.slice(2).length ? process.argv.slice(2) : [`${process.platform}-${process.arch}`];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Downloads url to dest, resuming a partial file, retrying up to 60 times. */
async function download(url, dest) {
  if (fs.existsSync(dest)) return;
  const part = `${dest}.part`;
  for (let attempt = 1; ; attempt++) {
    const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    try {
      const res = await fetch(url, { redirect: 'follow', headers: have ? { Range: `bytes=${have}-` } : {} });
      if (res.status === 416) break; // already complete
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const append = res.status === 206;
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part, { flags: append ? 'a' : 'w' }));
      break;
    } catch (err) {
      if (attempt >= 60) throw new Error(`${url}: ${err.message}`);
      process.stdout.write(`[ffmpeg]   connection dropped (${err.message}), resuming…\n`);
      await sleep(2000);
    }
  }
  fs.renameSync(part, dest);
}

fs.mkdirSync(cacheDir, { recursive: true });
for (const target of targets) {
  if (!SUPPORTED.includes(target)) {
    console.warn(`[ffmpeg] skipping ${target} (supported: ${SUPPORTED.join(', ')})`);
    continue;
  }
  const dir = path.join(root, 'vendor', 'ffmpeg', target);
  const exe = path.join(dir, target.startsWith('win32') ? 'ffmpeg.exe' : 'ffmpeg');
  if (fs.existsSync(exe)) {
    console.log(`[ffmpeg] ${target}: ready`);
    continue;
  }
  fs.mkdirSync(dir, { recursive: true });
  console.log(`[ffmpeg] ${target}: downloading ffmpeg ${RELEASE}…`);
  const gz = path.join(cacheDir, `ffmpeg-${target}.gz`);
  await download(`${BASE}/ffmpeg-${target}.gz`, gz);
  await pipeline(fs.createReadStream(gz), zlib.createGunzip(), fs.createWriteStream(`${exe}.tmp`));
  fs.renameSync(`${exe}.tmp`, exe);
  fs.chmodSync(exe, 0o755);
  for (const doc of ['LICENSE', 'README']) {
    await download(`${BASE}/${target}.${doc}`, path.join(dir, `${doc}.txt`));
  }
  console.log(`[ffmpeg] ${target}: ready`);
}
