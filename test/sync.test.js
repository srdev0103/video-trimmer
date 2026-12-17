// Picture and sound must stay in sync after an export.
//
// The test videos flash white and beep at every whole second; after an export
// each flash must still line up with its beep (within a frame). Sources cover
// the cases that used to drift: a TV recording (MPEG-TS, interlaced, no seek
// index), variable frame rate, and MP4 edit lists.
//   VIDEO_TRIMMER_FFMPEG=/path/to/ffmpeg npm test     (default: ffmpeg on PATH)
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as ff from '../src/main/ffmpeg.js';
import { canCutLosslessly } from '../src/shared/formats.js';

const FFMPEG = process.env.VIDEO_TRIMMER_FFMPEG || 'ffmpeg';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-sync-'));
const f = (name) => path.join(dir, name);
const make = (args) => ff.runFfmpeg(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

const flash = (size, rate, extra = '') =>
  ['-f', 'lavfi', '-i', `color=black:s=${size}:r=${rate},format=yuv420p,geq=lum='if(lt(mod(T\\,1)\\,0.02)\\,235\\,16)':cb=128:cr=128${extra}`];
const beep = (rate) => ['-f', 'lavfi', '-i', `aevalsrc='if(lt(mod(t\\,1)\\,0.05)\\,sin(2*PI*1000*t)\\,0)':s=${rate}:d=30`];

before(async () => {
  await Promise.all([
    make([...flash('720x576', 50, ',tinterlace=4,setfield=tff'), ...beep(48000), '-t', '24', '-c:v', 'libx264', '-flags', '+ildct+ilme',
      '-x264opts', 'tff=1', '-bf', '2', '-c:a', 'mp2', '-f', 'mpegts', f('tv.ts')]),
    make([...flash('320x180', 60, ",select='not(between(mod(n\\,7)\\,3\\,4))'"), ...beep(48000), '-t', '24', '-fps_mode', 'vfr',
      '-c:v', 'libx264', '-bf', '2', '-c:a', 'aac', f('vfr.mp4')]),
    make([...flash('320x180', 30), ...beep(44100), '-t', '24', '-c:v', 'libx264', '-bf', '3', '-c:a', 'aac', f('clean.mp4')]),
  ]);
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Offsets (ms) between each beep and the nearest flash; positive = picture late. */
async function offsets(file, { ignoreEditList = false } = {}) {
  const pre = ignoreEditList ? ['-ignore_editlist', '1'] : [];
  const v = await ff.runFfmpeg(FFMPEG, ['-hide_banner', ...pre, '-i', file, '-an', '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG', '-f', 'null', '-'], { allowFailure: true });
  const flashes = [];
  let t = null;
  let bright = false;
  for (const line of v.stderr.split('\n')) {
    const p = /pts_time:([-\d.]+)/.exec(line);
    if (p) t = Number(p[1]);
    const y = /YAVG=([\d.]+)/.exec(line);
    if (y && t !== null) {
      const now = Number(y[1]) > 100;
      if (now && !bright) flashes.push(t);
      bright = now;
    }
  }
  const a = await ff.runFfmpeg(FFMPEG, ['-hide_banner', ...pre, '-i', file, '-vn', '-af', 'silencedetect=n=-35dB:d=0.1', '-f', 'null', '-'], { allowFailure: true });
  const beeps = [...a.stderr.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1])).slice(0, -1); // the last is the file's end
  const out = [];
  for (const b of beeps) {
    const nearest = flashes.reduce((best, x) => (best === null || Math.abs(x - b) < Math.abs(best - b) ? x : best), null);
    if (nearest !== null && Math.abs(nearest - b) < 0.45) out.push(Math.round((nearest - b) * 1000));
  }
  return out;
}

async function exported(input, name, job) {
  const info = await ff.probe(FFMPEG, f(input));
  const output = f(name);
  await ff.runPlan(FFMPEG, ff.planExport({ input: f(input), output, quality: 'small', includeAudio: true, format: 'mp4', codec: 'h264', ...job }, info, dir));
  return output;
}

/** Every flash/beep pair within `tol` ms of the source's own offset. */
async function assertInSync(input, output, tol, what) {
  const src = await offsets(f(input));
  const base = src.reduce((s, x) => s + x, 0) / src.length;
  const got = await offsets(output);
  assert.ok(got.length >= 8, `${what}: only ${got.length} flash/beep pairs found`);
  const worst = got.reduce((w, x) => (Math.abs(x - base) > Math.abs(w - base) ? x : w), got[0]);
  assert.ok(Math.abs(worst - base) <= tol, `${what}: picture−sound ${worst} ms, source ${Math.round(base)} ms (allowed ±${tol})`);
}

const PARTS = [{ start: 2.3, end: 8.5 }, { start: 12.2, end: 21.7 }];

test('TV recording (MPEG-TS): precise export with a part removed stays in sync', async () => {
  // Used to put the picture seconds behind in the first part, and drift ~300 ms after the cut.
  await assertInSync('tv.ts', await exported('tv.ts', 'tv-precise.mp4', { mode: 'precise', ranges: PARTS }), 45, 'TV, precise');
});

test('TV recording: "Fast" is exported precisely instead, and stays in sync', async () => {
  const info = await ff.probe(FFMPEG, f('tv.ts'));
  assert.equal(canCutLosslessly(info), false);
  const plan = ff.planExport({ input: f('tv.ts'), output: f('tv-fast.mp4'), mode: 'fast', format: 'mp4', codec: 'h264', ranges: PARTS }, info, dir);
  assert.ok(plan.steps[0].args.includes('-filter_complex'), 're-encoded, not copied');
  await assertInSync('tv.ts', await exported('tv.ts', 'tv-fast.mp4', { mode: 'fast', ranges: PARTS }), 45, 'TV, fast');
});

test('variable frame rate: precise export with a part removed stays in sync', async () => {
  await assertInSync('vfr.mp4', await exported('vfr.mp4', 'vfr-precise.mp4', { mode: 'precise', ranges: PARTS }), 35, 'VFR, precise');
});

test('ordinary MP4: precise and fast exports stay in sync', async () => {
  await assertInSync('clean.mp4', await exported('clean.mp4', 'clean-precise.mp4', { mode: 'precise', ranges: PARTS }), 35, 'MP4, precise');
  await assertInSync('clean.mp4', await exported('clean.mp4', 'clean-fast.mp4', { mode: 'fast', ranges: [{ start: 2.3, end: 21.7 }] }), 35, 'MP4, fast');
});

test('MP4 exports are in sync even in players that ignore edit lists', async () => {
  const out = await exported('clean.mp4', 'clean-noedts.mp4', { mode: 'precise', ranges: [{ start: 2.3, end: 21.7 }] });
  const got = await offsets(out, { ignoreEditList: true });
  const mean = got.reduce((s, x) => s + x, 0) / got.length;
  // Without negative composition offsets the picture showed ~2 frames (≈70 ms) late there.
  assert.ok(Math.abs(mean) <= 30, `picture−sound ${Math.round(mean)} ms when edit lists are ignored`);
});

test('export frame rates are exact', () => {
  assert.equal(ff.exportFrameRate({ fps: 29.97, tbr: 29.97 }), '30000/1001');
  assert.equal(ff.exportFrameRate({ fps: 25, tbr: 25 }), '25');
  assert.equal(ff.exportFrameRate({ fps: 59.94, tbr: 59.94 }), '60000/1001');
  assert.equal(ff.exportFrameRate({ fps: 42.89, tbr: 60 }), '60'); // variable frame rate: its nominal rate
  assert.equal(ff.exportFrameRate({ fps: 12.5, tbr: 1000 }), '12.5');
  assert.equal(ff.exportFrameRate({ fps: 240, tbr: 240 }), '60');
});
