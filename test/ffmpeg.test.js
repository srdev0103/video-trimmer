// Runs real ffmpeg exports on small generated videos.
//   VIDEO_TRIMMER_FFMPEG=/path/to/ffmpeg npm test     (default: ffmpeg on PATH)
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import * as ff from '../src/main/ffmpeg.js';

const FFMPEG = process.env.VIDEO_TRIMMER_FFMPEG || 'ffmpeg';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-test-'));
const f = (name) => path.join(dir, name);
let hasZscale = false;

const make = (args) => ff.runFfmpeg(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const src = (size, rate, dur) => ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}:duration=${dur}`];
const tone = (dur) => ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${dur}`];

before(async () => {
  await Promise.all([
    make([...src('640x360', 30, 10), ...tone(10), '-c:v', 'libx264', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', f('landscape.mp4')]),
    make([...src('360x640', 25, 6), ...tone(6), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', f('portrait.mov')]),
    make([...src('320x240', 30, 4), '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', f('noaudio.webm')]),
    make([...tone(5), '-c:a', 'libmp3lame', f('audio.mp3')]),
    make([...src('320x180', 30, 3), '-vf', 'setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc',
      '-c:v', 'libx265', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', f('hdr.mp4')]),
    make([...src('321x181', 30, 3), ...tone(3), '-c:v', 'mpeg4', '-c:a', 'libmp3lame', '-shortest', f('odd.avi')]),
    make([...src('1280x720', 30, 40), '-c:v', 'libx264', '-preset', 'ultrafast', f('long.mp4')]),
  ]);
  await make(['-display_rotation', '90', '-i', f('landscape.mp4'), '-c', 'copy', f('rotated.mp4')]);
  const { stdout } = await ff.runFfmpeg(FFMPEG, ['-hide_banner', '-filters'], { collectStdout: true });
  hasZscale = / zscale /.test(stdout.toString());
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

const info = (name) => ff.probe(FFMPEG, f(name));
async function exportTo(name, job, input = 'landscape.mp4') {
  const output = f(name);
  const plan = ff.planExport({ input: f(input), output, quality: 'small', includeAudio: true, ...job }, await info(input), dir);
  let last = 0;
  await ff.runPlan(FFMPEG, plan, { onProgress: (p) => (last = p) });
  assert.ok(last > 0.99, `progress reached ${last}`);
  return ff.probe(FFMPEG, output);
}
const near = (actual, expected, tol, what) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${what}: ${actual} is not within ${tol} of ${expected}`);

test('probe reads duration, streams and rotation', async () => {
  const land = await info('landscape.mp4');
  near(land.duration, 10, 0.05, 'duration');
  assert.equal(land.video.codec, 'h264');
  assert.deepEqual([land.video.width, land.video.height, land.video.fps], [640, 360, 30]);
  assert.equal(land.audio[0].codec, 'aac');
  assert.ok(ff.likelyPlayable(land));

  const rot = await info('rotated.mp4');
  assert.equal(Math.abs(rot.video.rotation), 90);
  assert.deepEqual([rot.video.displayWidth, rot.video.displayHeight], [360, 640]);

  const hdr = await info('hdr.mp4');
  assert.equal(hdr.video.codec, 'hevc');
  assert.ok(hdr.video.hdr && hdr.video.tenBit);
  assert.equal(hdr.audio.length, 0);

  const mp3 = await info('audio.mp3');
  assert.equal(mp3.video, null);
  assert.equal(mp3.audio[0].codec, 'mp3');
  assert.ok(ff.likelyPlayable(mp3));

  const avi = await info('odd.avi');
  assert.equal(avi.video.codec, 'mpeg4');
  assert.equal(ff.likelyPlayable(avi), false, 'AVI needs a preview copy');
  assert.ok(ff.likelyPlayable(await info('noaudio.webm')));
});

test('probe rejects a file that is not a video', async () => {
  fs.writeFileSync(f('notes.txt'), 'hello');
  await assert.rejects(ff.probe(FFMPEG, f('notes.txt')));
});

test('precise export joins the kept parts frame-accurately', async () => {
  const out = await exportTo('precise.mp4', { mode: 'precise', format: 'mp4', codec: 'h264', ranges: [{ start: 1, end: 3 }, { start: 6, end: 8.5 }] });
  near(out.duration, 4.5, 0.08, 'output length');
  assert.equal(out.video.codec, 'h264');
  assert.equal(out.audio[0].codec, 'aac');
  assert.deepEqual([out.video.width, out.video.height], [640, 360]);
});

test('fast export copies without re-encoding', async () => {
  const one = await exportTo('fast1.mp4', { mode: 'fast', ranges: [{ start: 4, end: 8 }] });
  near(one.duration, 4, 0.2, 'single part'); // 4 s is on a keyframe (every 2 s); audio may run a frame long
  const two = await exportTo('fast2.mp4', { mode: 'fast', ranges: [{ start: 0, end: 2 }, { start: 6, end: 8 }] });
  near(two.duration, 4, 0.25, 'two parts');
  assert.equal(two.video.codec, 'h264');
  assert.equal(two.audio[0].codec, 'aac');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('part')), [], 'no leftover parts in the folder');
});

test('WebM, MP3 and MKV exports', async () => {
  const webm = await exportTo('out.webm', { mode: 'precise', format: 'webm', ranges: [{ start: 2, end: 4 }], resolution: 240 });
  assert.equal(webm.video.codec, 'vp9');
  assert.equal(webm.audio[0].codec, 'opus');
  assert.deepEqual([webm.video.width, webm.video.height], [426, 240]);

  const mp3 = await exportTo('out.mp3', { mode: 'precise', format: 'mp3', ranges: [{ start: 1, end: 2 }, { start: 5, end: 7 }] });
  assert.equal(mp3.video, null);
  near(mp3.duration, 3, 0.1, 'mp3 length');

  const mkv = await exportTo('out.mkv', { mode: 'precise', format: 'mkv', codec: 'hevc', ranges: [{ start: 0, end: 1.5 }] });
  assert.equal(mkv.video.codec, 'hevc');
});

test('resolution follows the short side and never upscales', async () => {
  const p = await exportTo('portrait480.mp4', { mode: 'precise', format: 'mp4', ranges: [{ start: 0, end: 1 }], resolution: 480 }, 'portrait.mov');
  assert.deepEqual([p.video.width, p.video.height], [360, 640], 'not upscaled');
  const q = await exportTo('portrait240.mp4', { mode: 'precise', format: 'mp4', ranges: [{ start: 0, end: 1 }], resolution: 240 }, 'portrait.mov');
  assert.deepEqual([q.video.width, q.video.height], [240, 426]);
  const r = await exportTo('rotated240.mp4', { mode: 'precise', format: 'mp4', ranges: [{ start: 0, end: 1 }], resolution: 240 }, 'rotated.mp4');
  assert.deepEqual([r.video.displayWidth, r.video.displayHeight], [240, 426], 'phone rotation respected');
});

test('odd sizes, missing audio and muted exports', async () => {
  const odd = await exportTo('odd.mp4', { mode: 'precise', format: 'mp4', ranges: [{ start: 0.5, end: 2 }] }, 'odd.avi');
  assert.deepEqual([odd.video.width, odd.video.height], [320, 180]);
  const silent = await exportTo('silent.mp4', { mode: 'precise', format: 'mp4', ranges: [{ start: 0, end: 1 }, { start: 2, end: 3 }] }, 'noaudio.webm');
  assert.equal(silent.audio.length, 0);
  near(silent.duration, 2, 0.08, 'video-only length');
  const muted = await exportTo('muted.mp4', { mode: 'precise', format: 'mp4', includeAudio: false, ranges: [{ start: 0, end: 1 }] });
  assert.equal(muted.audio.length, 0);
});

test('HDR: H.265 keeps it, H.264 converts it', async () => {
  const keep = await exportTo('hdr-keep.mp4', { mode: 'precise', format: 'mp4', codec: 'hevc', ranges: [{ start: 0, end: 1 }] }, 'hdr.mp4');
  assert.ok(keep.video.tenBit && keep.video.hdr, 'still 10-bit HLG');
  if (!hasZscale) return test.skip?.('this ffmpeg has no zscale; the bundled builds do');
  const sdr = await exportTo('hdr-sdr.mp4', { mode: 'precise', format: 'mp4', codec: 'h264', ranges: [{ start: 0, end: 1 }] }, 'hdr.mp4');
  assert.equal(sdr.video.pixFmt, 'yuv420p');
  assert.ok(!sdr.video.hdr);
});

test('preview copy and thumbnails', async () => {
  const proxy = f('proxy.mp4');
  await ff.runFfmpeg(FFMPEG, ff.proxyArgs(f('odd.avi'), proxy));
  const p = await ff.probe(FFMPEG, proxy);
  assert.equal(p.video.codec, 'h264');
  near(p.duration, 3, 0.1, 'proxy length');
  const jpg = await ff.thumbnail(FFMPEG, f('landscape.mp4'), 5, 72);
  assert.ok(jpg && jpg[0] === 0xff && jpg[1] === 0xd8, 'JPEG');
  assert.equal(await ff.thumbnail(FFMPEG, f('landscape.mp4'), 60, 72), null, 'past the end');
});

test('an export can be cancelled', async () => {
  const controller = new AbortController();
  const plan = ff.planExport({ input: f('long.mp4'), output: f('cancel.mp4'), mode: 'precise', format: 'mp4', codec: 'hevc', quality: 'high', ranges: [{ start: 0, end: 40 }] }, await info('long.mp4'));
  setTimeout(() => controller.abort(), 400);
  await assert.rejects(ff.runPlan(FFMPEG, plan, { signal: controller.signal }), { name: 'AbortError' });
});

test('plans refuse impossible exports', async () => {
  const i = await info('landscape.mp4');
  assert.throws(() => ff.planExport({ input: f('landscape.mp4'), output: f('landscape.mp4'), mode: 'precise', format: 'mp4', ranges: [{ start: 0, end: 1 }] }, i), /different file name/);
  assert.throws(() => ff.planExport({ input: f('landscape.mp4'), output: f('x.mp4'), mode: 'precise', format: 'mp4', ranges: [] }, i), /every part/);
  const noAudio = await info('noaudio.webm');
  assert.throws(() => ff.planExport({ input: f('noaudio.webm'), output: f('x.mp3'), mode: 'precise', format: 'mp3', ranges: [{ start: 0, end: 1 }] }, noAudio), /no audio/);
});

test('Precise exports default to High quality at the original size', async () => {
  const plan = ff.planExport({ input: f('long.mp4'), output: f('hq.mp4'), mode: 'precise', format: 'mp4', codec: 'h264', ranges: [{ start: 2, end: 6 }] }, await info('long.mp4'));
  const args = plan.steps[0].args;
  assert.equal(args[args.indexOf('-crf') + 1], '16', 'High is the default');
  assert.ok(!/scale='if/.test(args.join(' ')), 'no downscaling unless a smaller size is chosen');
  await ff.runPlan(FFMPEG, plan);
  const out = await ff.probe(FFMPEG, f('hq.mp4'));
  assert.deepEqual([out.video.width, out.video.height], [1280, 720]);
  const crf = (q) => { const a = ff.planExport({ input: f('long.mp4'), output: f('x.mp4'), mode: 'precise', format: 'mp4', codec: 'h264', quality: q, ranges: [{ start: 0, end: 1 }] }, { ...out, format: 'mov,mp4' }).steps[0].args; return Number(a[a.indexOf('-crf') + 1]); };
  assert.ok(crf('high') < crf('balanced') && crf('balanced') < crf('small'), 'each step keeps more detail than the next');
});

/** A mask like the window paints: RGBA, opaque white inside the box (fractions of the picture), clear elsewhere. */
function maskPng(file, w, h, [x0, y0, x1, y1]) {
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 4);
    for (let x = 0; x < w; x++) {
      const inside = x >= x0 * w && x < x1 * w && y >= y0 * h && y < y1 * h;
      row.writeUInt32BE(inside ? 0xffffffff : 0xffffff00, 1 + x * 4);
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type), data])));
    return Buffer.concat([len, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]));
}

/** PSNR (dB) of a region of two videos, over a stretch of time. */
async function regionPsnr(a, b, [x0, y0, x1, y1], from, to) {
  const crop = `crop=iw*${x1 - x0}:ih*${y1 - y0}:iw*${x0}:ih*${y0}`;
  const { stderr } = await ff.runFfmpeg(FFMPEG, ['-hide_banner', '-ss', String(from), '-t', String(to - from), '-i', a,
    '-ss', String(from), '-t', String(to - from), '-i', b, '-lavfi', `[0:v]${crop}[x];[1:v]${crop}[y];[x][y]psnr`, '-f', 'null', '-']);
  const m = /average:([\d.]+|inf)/.exec(stderr);
  return m[1] === 'inf' ? 99 : Number(m[1]);
}

test('blurred areas: windows follow the joined parts', () => {
  const ranges = [{ start: 1, end: 4 }, { start: 6, end: 9 }];
  assert.deepEqual(ff.blurWindows({ start: 2, end: 7 }, ranges), [[1, 4]], 'touching windows join');
  assert.deepEqual(ff.blurWindows({ start: 0, end: 2 }, ranges), [[0, 1]]);
  assert.deepEqual(ff.blurWindows({ start: 3, end: 3.5 }, ranges), [[2, 2.5]]);
  assert.deepEqual(ff.blurWindows({ start: 4, end: 6 }, ranges), [], 'only in a removed part');
  assert.deepEqual(ff.blurWindows({ start: 0, end: 10 }, [{ start: 0, end: 2 }, { start: 3, end: 5 }]), [[0, 4]]);
});

test('blurred areas: only the painted part, only while it is shown, at any output size', async () => {
  const box = [0.25, 0.25, 0.75, 0.75];
  maskPng(f('mask.png'), 320, 180, box); // half the picture's size: it is stretched to fit
  const ranges = [{ start: 1, end: 4 }, { start: 6, end: 9 }];
  const job = { mode: 'precise', format: 'mp4', codec: 'h264', quality: 'high', ranges };
  const blurs = [{ mask: f('mask.png'), start: 2.5, end: 6.5, strength: 'strong' }];
  const plain = await exportTo('plain.mp4', job);
  const blurred = await exportTo('blurred.mp4', { ...job, blurs });
  near(blurred.duration, plain.duration, 0.05, 'same length');
  assert.deepEqual([blurred.video.width, blurred.video.height], [640, 360]);
  // Output time: 0–3 s is source 1–4 (blurred from 1.5 s), 3–6 s is source 6–9 (blurred until 3.5 s).
  const inside = [0.3, 0.3, 0.7, 0.7];
  const outside = [0, 0, 1, 0.2];
  const p = (region, from, to) => regionPsnr(f('blurred.mp4'), f('plain.mp4'), region, from, to);
  assert.ok((await p(inside, 1.6, 3.4)) < 30, 'the painted part is blurred while it is shown');
  assert.ok((await p(inside, 0, 1.4)) > 38, 'not before');
  assert.ok((await p(inside, 3.7, 6)) > 38, 'not after');
  assert.ok((await p(outside, 0, 6)) > 38, 'the rest of the picture is untouched');

  // Fast exports can't blur: they become precise. A blur only in a removed part changes nothing.
  const fast = ff.planExport({ input: f('landscape.mp4'), output: f('x.mp4'), ...job, mode: 'fast', blurs }, await info('landscape.mp4'));
  assert.ok(fast.steps[0].args.includes('-filter_complex') && fast.steps[0].args.join(' ').includes('gblur'));
  const unseen = ff.planExport({ input: f('landscape.mp4'), output: f('x.mp4'), ...job, blurs: [{ ...blurs[0], start: 4.2, end: 5.8 }] }, await info('landscape.mp4'));
  assert.ok(!unseen.steps[0].args.join(' ').includes('gblur'));

  // Smaller output: the blur scales with it. HDR kept as 10-bit H.265 stays 10-bit.
  const small = await exportTo('blurred-small.mp4', { ...job, resolution: 240, blurs });
  assert.deepEqual([small.video.width, small.video.height], [426, 240]);
  const hdr = await exportTo('blurred-hdr.mp4', { ...job, codec: 'hevc', ranges: [{ start: 0, end: 2 }], blurs: [{ ...blurs[0], start: 0, end: 3 }] }, 'hdr.mp4');
  assert.equal(hdr.video.pixFmt, 'yuv420p10le');
});
