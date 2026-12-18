// Runs real ffmpeg exports on small generated videos.
//   VIDEO_TRIMMER_FFMPEG=/path/to/ffmpeg npm test     (default: ffmpeg on PATH)
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
