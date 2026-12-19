// Everything that talks to ffmpeg: reading a file's details, thumbnails,
// preview copies and the export itself. No Electron here, so it can be
// tested with plain Node.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FORMATS, canCutLosslessly } from '../shared/formats.js';
import { BLUR_STRENGTHS } from '../shared/edit-model.js';

export { FORMATS };

// ---------------------------------------------------------------- running

/**
 * Runs ffmpeg. Resolves with { stdout: Buffer, stderr: string, code }.
 * With `duration` and `onProgress`, reports 0…1 from ffmpeg's -progress output
 * (the caller must include `-progress pipe:1` in args). With `allowFailure`,
 * a non-zero exit resolves instead of rejecting (used for probing).
 */
export function runFfmpeg(ffmpeg, args, { duration, onProgress, signal, allowFailure = false, collectStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    let stderr = '';
    let pending = '';
    let finished = false;

    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      if (collectStdout) { out.push(chunk); return; }
      if (!onProgress) return;
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line.trim());
        if (m && duration > 0) onProgress(Math.min(1, Number(m[1]) / 1e6 / duration));
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err.code === 'ENOENT' ? new Error(`ffmpeg was not found at ${ffmpeg}`) : err);
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(abortError());
      const result = { stdout: Buffer.concat(out), stderr, code };
      if (code === 0 || allowFailure) resolve(result);
      else reject(new Error(explainFailure(stderr) || `ffmpeg stopped with code ${code}`));
    });
  });
}

function abortError() {
  const err = new Error('Cancelled');
  err.name = 'AbortError';
  return err;
}

/** The last meaningful lines of ffmpeg's log, for an error message. */
export function explainFailure(stderr) {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(frame=|size=|Press \[q\]|\s*(Stream|Duration|Input|Output|Metadata|encoder|major_brand|minor_version|compatible_brands|creation_time|handler_name|vendor_id|Side data|displaymatrix))/i.test(l));
  return lines.slice(-6).join('\n');
}

// ---------------------------------------------------------------- probing

/** Reads a file's duration and streams from `ffmpeg -i` output. */
export async function probe(ffmpeg, file) {
  const { stderr } = await runFfmpeg(ffmpeg, ['-hide_banner', '-i', file], { allowFailure: true });
  const info = parseProbe(stderr);
  if (!info.ok) {
    const reason = /Invalid data found|could not find codec|moov atom not found/i.test(stderr)
      ? 'This file is not a video ffmpeg can read, or it is damaged.'
      : explainFailure(stderr) || 'ffmpeg could not read this file.';
    throw new Error(reason);
  }
  return info;
}

export function parseProbe(text) {
  const info = {
    ok: false,
    format: '',
    duration: 0,
    start: 0,
    bitrate: 0,
    video: null,
    audio: [],
    subtitleCount: 0,
  };
  const input = /Input #0, (.+?), from /.exec(text);
  if (!input) return info;
  info.format = input[1];

  const dur = /Duration: (\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text);
  if (dur) info.duration = Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]);
  const start = /Duration: [^\n]*?start: (-?\d+(?:\.\d+)?)/.exec(text);
  if (start) info.start = Number(start[1]);
  const br = /Duration: [^\n]*?bitrate: (\d+) kb\/s/.exec(text);
  if (br) info.bitrate = Number(br[1]) * 1000;

  let lastVideo = null;
  for (const line of text.split(/\r?\n/)) {
    const s = /^\s*Stream #0:(\d+)(?:\[0x[0-9a-f]+\])?(?:\([^)]*\))?: (Video|Audio|Subtitle|Data|Attachment): (.*)$/.exec(line);
    if (s) {
      const index = Number(s[1]);
      const kind = s[2];
      const rest = s[3];
      const codec = rest.split(/[\s,(]/)[0];
      if (kind === 'Video') {
        lastVideo = null;
        if (/\(attached pic\)/.test(rest)) continue; // cover art, not the video
        const size = /, (\d{2,5})x(\d{2,5})/.exec(rest);
        const fps = /, ([\d.]+) fps/.exec(rest) || /, ([\d.]+)k? tbr/.exec(rest);
        const tbr = /, ([\d.]+)(k?) tbr/.exec(rest);
        const pix = /^[^,]+, ([a-z0-9_]+)/.exec(rest);
        const stream = {
          index,
          codec,
          width: size ? Number(size[1]) : 0,
          height: size ? Number(size[2]) : 0,
          fps: fps ? Number(fps[1]) : 0,
          tbr: tbr ? Number(tbr[1]) * (tbr[2] ? 1000 : 1) : 0,
          pixFmt: pix ? pix[1] : '',
          hdr: /smpte2084|arib-std-b67/.test(rest),
          tenBit: /p10|p12|10le|12le|10be/.test(pix ? pix[1] : ''),
          rotation: 0,
        };
        if (!info.video) {
          info.video = stream;
          lastVideo = stream;
        }
      } else if (kind === 'Audio') {
        lastVideo = null;
        const hz = /, (\d+) Hz/.exec(rest);
        const layout = /Hz, ([^,]+)/.exec(rest);
        info.audio.push({ index, codec, sampleRate: hz ? Number(hz[1]) : 0, channels: layout ? layout[1].trim() : '' });
      } else {
        lastVideo = null;
        if (kind === 'Subtitle') info.subtitleCount++;
      }
      continue;
    }
    const rot = /(?:displaymatrix|display matrix): rotation of (-?[\d.]+) degrees/i.exec(line);
    if (rot && lastVideo) lastVideo.rotation = Math.round(Number(rot[1]));
  }
  if (info.video) {
    const turned = Math.abs(info.video.rotation) % 180 === 90;
    info.video.displayWidth = turned ? info.video.height : info.video.width;
    info.video.displayHeight = turned ? info.video.width : info.video.height;
    if (!(info.video.fps > 0 && info.video.fps < 1000)) info.video.fps = 30;
  }
  info.ok = Boolean(info.video || info.audio.length);
  return info;
}

const PLAYABLE_VIDEO = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1', 'theora']);
const PLAYABLE_AUDIO = /^(aac|mp3|opus|vorbis|flac|pcm_(s16le|s24le|s32le|f32le|u8|s16be|s24be))$/;
const PLAYABLE_FORMAT = /(^|,)(mov|mp4|matroska|webm|ogg|mp3|wav|flac)(,|$)/;

/** Whether Electron's built-in player can probably play the file directly. */
export function likelyPlayable(info) {
  if (!PLAYABLE_FORMAT.test(info.format)) return false;
  if (info.video && !PLAYABLE_VIDEO.has(info.video.codec)) return false;
  if (info.audio[0] && !PLAYABLE_AUDIO.test(info.audio[0].codec)) return false;
  return true;
}

// ---------------------------------------------------------------- thumbnails & preview

/** One JPEG frame at `time`, `height` pixels tall. Resolves null past the end. */
export async function thumbnail(ffmpeg, file, time, height, signal) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-noaccurate_seek',
    '-ss', time.toFixed(3), '-i', file,
    '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn',
    '-vf', `scale=-2:${height}:flags=bilinear,format=yuvj420p`,
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '6', 'pipe:1',
  ];
  const { stdout } = await runFfmpeg(ffmpeg, args, { collectStdout: true, allowFailure: true, signal });
  return stdout.length ? stdout : null;
}

/** A small H.264 copy for files the built-in player can't open. */
export function proxyArgs(file, output) {
  return [
    '-hide_banner', '-y', '-i', file,
    '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn',
    '-vf', "scale=-2:'min(720,ih)':flags=fast_bilinear,format=yuv420p",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '27', '-g', '30',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-movflags', '+faststart',
    '-progress', 'pipe:1', '-nostats',
    output,
  ];
}

// ---------------------------------------------------------------- export

// Constant-quality encoding (CRF: lower is closer to the original). On a 1080p60
// concert recording, H.264 CRF 16 scored 47.4 dB PSNR against the original,
// against 43.7 dB at CRF 22, the old default: fine detail stays sharp.
const VIDEO_ENCODERS = {
  h264: (q) => ['-c:v', 'libx264', '-preset', 'medium', '-crf', String({ high: 16, balanced: 19, small: 24 }[q] ?? 16)],
  hevc: (q) => ['-c:v', 'libx265', '-preset', 'medium', '-crf', String({ high: 18, balanced: 22, small: 27 }[q] ?? 18),
    '-tag:v', 'hvc1', '-x265-params', 'log-level=error'],
  vp9: (q) => ['-c:v', 'libvpx-vp9', '-crf', String({ high: 20, balanced: 27, small: 34 }[q] ?? 20), '-b:v', '0',
    '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4'],
};

const AUDIO_ENCODERS = {
  aac: (q) => ['-c:a', 'aac', '-b:a', { high: '256k', balanced: '192k', small: '128k' }[q] ?? '256k'],
  opus: (q) => ['-c:a', 'libopus', '-b:a', { high: '160k', balanced: '128k', small: '96k' }[q] ?? '160k'],
  mp3: (q) => ['-c:a', 'libmp3lame', '-q:a', String({ high: 0, balanced: 2, small: 5 }[q] ?? 0)],
};

const sec = (t) => Math.max(0, t).toFixed(3);

/** The video filter chain applied after the parts are joined. */
export function videoFilters({ resolution, codec, info }) {
  const f = [];
  const v = info.video;
  const keepTenBit = codec === 'hevc' && v.tenBit;
  if (v.hdr && !keepTenBit) {
    // HDR (e.g. iPhone) to normal colours, so it doesn't look grey and washed out.
    f.push('zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0', 'zscale=t=bt709:m=bt709:r=tv');
  }
  const target = Number(resolution) || 0;
  if (target) {
    // "720" means the short side: 1280×720 landscape, 720×1280 portrait. Never upscales.
    f.push(`scale='if(gte(iw,ih),-2,min(${target},iw))':'if(gte(iw,ih),min(${target},ih),-2)'`);
  }
  f.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  f.push(`format=${keepTenBit ? 'yuv420p10le' : 'yuv420p'}`);
  return f.join(',');
}

/**
 * When a blurred area shows in the exported video: its source times mapped
 * onto the joined parts, as [from, to) windows in seconds of the output.
 */
export function blurWindows(area, ranges) {
  const windows = [];
  let offset = 0;
  for (const r of ranges) {
    const a = Math.max(area.start, r.start);
    const b = Math.min(area.end, r.end);
    if (b - a > 0.0005) {
      const from = offset + a - r.start;
      const last = windows[windows.length - 1];
      if (last && Math.abs(last[1] - from) < 0.0005) last[1] = offset + b - r.start;
      else windows.push([from, offset + b - r.start]);
    }
    offset += r.end - r.start;
  }
  return windows;
}

/**
 * The filters that blur the painted areas of the joined, scaled picture.
 * Each area's mask is an RGBA image (painted = opaque) given as its own
 * input; it is stretched over the picture, so any size with the same shape
 * works. The whole frame is blurred, then only the painted part of that
 * blurred copy is laid over the picture, only while the area is shown.
 */
function blurFilters(blurs, { from, to, firstInput, ranges, total, shortSide, tenBit }) {
  const graph = [];
  blurs.forEach((area, k) => {
    const windows = blurWindows(area, ranges);
    const whole = windows.length === 1 && windows[0][0] <= 0.0005 && windows[0][1] >= total - 0.0005;
    const t = (x) => Math.max(0, x - 0.0005).toFixed(4); // frames are on exact times: keep [from, to)
    const enable = whole ? '' : `:enable='${windows.map(([a, b]) => `gte(t,${t(a)})*lt(t,${t(b)})`).join('+')}'`;
    const sigma = Math.max(0.5, Math.round((BLUR_STRENGTHS[area.strength] ?? BLUR_STRENGTHS.medium) * shortSide * 10) / 10);
    const input = k === 0 ? from : `bl${k}`;
    const output = k === blurs.length - 1 ? to : `bl${k + 1}`;
    graph.push(
      `[${firstInput + k}:v]format=rgba,alphaextract[mask${k}]`,
      `[${input}]split[base${k}][soft${k}]`,
      `[soft${k}]gblur=sigma=${sigma}:steps=2${enable}[blurred${k}]`,
      `[mask${k}][blurred${k}]scale2ref=w=iw:h=ih:flags=bicubic[fit${k}][ref${k}]`,
      `[ref${k}]format=yuva420p[alpha${k}]`,
      `[alpha${k}][fit${k}]alphamerge[patch${k}]`,
      `[base${k}][patch${k}]overlay=format=${tenBit ? 'yuv420p10' : 'yuv420'}${enable}[${output}]`,
    );
  });
  return graph;
}

/** The blurred areas an export applies: those with a mask that show in a kept part. */
const activeBlurs = (job, ranges) => (job.blurs || []).filter((b) => b.mask && blurWindows(b, ranges).length);

/**
 * Plans an export as a list of ffmpeg runs.
 *   job: { input, output, ranges:[{start,end}], mode:'precise'|'fast',
 *          format, codec, quality, resolution, includeAudio,
 *          blurs:[{ mask (RGBA image path), start, end, strength }] }
 *   info: probe() result for the input
 * Returns { steps: [{ args, duration, weight }], tempFiles: [path], tempDir? }
 */
export function planExport(job, info, tempDir) {
  const { input, output, ranges } = job;
  if (!ranges.length) throw new Error('Nothing to export: every part of the video is removed.');
  if (path.resolve(input) === path.resolve(output)) {
    throw new Error('Choose a different file name. The export cannot replace the video it is cut from.');
  }
  const total = ranges.reduce((s, r) => s + (r.end - r.start), 0);
  // A lossless cut of a TV recording or DVD file would drift, and blurring
  // changes the picture: re-encode those.
  if (job.mode === 'fast' && (!canCutLosslessly(info) || (info.video && activeBlurs(job, ranges).length))) {
    const ext = path.extname(output).slice(1).toLowerCase();
    return planPrecise({ ...job, format: FORMATS[ext] ? ext : 'mkv' }, info, total); // (mkv: no MP4-only options)
  }
  return job.mode === 'fast' ? planFast(job, info, total, tempDir) : planPrecise(job, info, total);
}

// Standard frame rates, as exact fractions (29.97 is really 30000/1001).
const STANDARD_RATES = [
  [24000 / 1001, '24000/1001'], [24, '24'], [25, '25'], [30000 / 1001, '30000/1001'], [30, '30'], [48, '48'], [50, '50'],
  [60000 / 1001, '60000/1001'], [60, '60'], [100, '100'], [120000 / 1001, '120000/1001'], [120, '120'],
];

/**
 * The constant frame rate for a precise export: the video's own rate when
 * it's a standard one; for variable-frame-rate video (phones, screen
 * recordings) its nominal rate, at most 60.
 */
export function exportFrameRate(v) {
  const near = (x) => STANDARD_RATES.find(([r]) => Math.abs(r - x) < 0.02 * Math.max(1, r / 30));
  const own = near(v?.fps || 0);
  if (own) return own[1];
  const nominal = near(v?.tbr || 0);
  if (nominal && nominal[0] <= 60) return nominal[1];
  const f = Math.round(Math.min(60, Math.max(1, v?.fps || 30)) * 1000) / 1000;
  return String(f);
}

/** Containers without a seek index: jumping in can land after the keyframe, so start earlier. */
const UNINDEXED = /(^|,)(mpegts|mpeg|mpegvideo|avi|flv|asf|rm|h264|hevc|m4v|dv|vob)(,|$)/;

/**
 * Precise export: re-encodes exactly the kept parts, joined.
 *
 * Picture and sound stay in sync whatever the source is like. Each part is
 * read from a little before its start with the file's own timestamps kept
 * (-copyts), then cut at the same absolute times for picture and sound
 * (trim/atrim) and shifted back by the same amount. (Letting the jump set
 * the timestamps, as before, could put one stream seconds off in files
 * without a seek index, such as TV recordings.) The picture is given a
 * constant frame rate, so every part ends exactly where its sound ends and
 * the joins stay aligned, also for variable-frame-rate recordings.
 */
function planPrecise(job, info, total) {
  const { input, output, ranges, quality = 'high', includeAudio = true } = job;
  const format = FORMATS[job.format];
  if (!format) throw new Error(`Unknown format ${job.format}`);
  const codec = format.codecs.includes(job.codec) ? job.codec : format.codecs[0];
  const withVideo = Boolean(info.video) && format.codecs.length > 0;
  const withAudio = info.audio.length > 0 && (includeAudio || !withVideo);
  if (!withVideo && !withAudio) throw new Error('This video has no audio to export as MP3.');

  const lead = UNINDEXED.test(info.format) ? 10 : 2; // seconds read before each part
  const origin = Number.isFinite(info.start) ? info.start : 0; // the file's own clock at 0:00
  const rate = withVideo ? exportFrameRate(info.video) : null;
  const t = (x) => (x).toFixed(6);

  const args = ['-hide_banner', '-y', '-copyts'];
  for (const r of ranges) {
    const from = Math.max(0, r.start - lead);
    args.push('-ss', sec(from), '-t', sec(r.end - from + 1), '-i', input);
  }
  const blurs = withVideo ? activeBlurs(job, ranges) : [];
  for (const b of blurs) args.push('-i', b.mask);

  const graph = [];
  let joinInputs = '';
  ranges.forEach((r, i) => {
    const a = origin + r.start; // the part's start and end on the file's own clock
    const b = origin + r.end;
    if (withVideo) {
      graph.push(`[${i}:${info.video.index}]trim=start=${t(a)}:end=${t(b)},setpts=PTS-${t(a)}/TB,fps=${rate}[v${i}]`);
      joinInputs += `[v${i}]`;
    }
    if (withAudio) {
      graph.push(`[${i}:${info.audio[0].index}]atrim=start=${t(a)}:end=${t(b)},asetpts=PTS-${t(a)}/TB[a${i}]`);
      joinInputs += `[a${i}]`;
    }
  });
  graph.push(`${joinInputs}concat=n=${ranges.length}:v=${withVideo ? 1 : 0}:a=${withAudio ? 1 : 0}${withVideo ? '[vj]' : ''}${withAudio ? '[aj]' : ''}`);
  if (withVideo) {
    graph.push(`[vj]${videoFilters({ resolution: job.resolution, codec, info })}[${blurs.length ? 'scaled' : 'v'}]`);
    if (blurs.length) {
      const v = info.video;
      const target = Number(job.resolution) || 0;
      const short = Math.min(v.displayWidth || v.width, v.displayHeight || v.height) || 720;
      graph.push(...blurFilters(blurs, {
        from: 'scaled', to: 'v', firstInput: ranges.length, ranges, total,
        shortSide: target ? Math.min(target, short) : short,
        tenBit: codec === 'hevc' && v.tenBit,
      }));
    }
  }
  args.push('-filter_complex', graph.join(';'));
  if (withVideo) args.push('-map', '[v]', ...VIDEO_ENCODERS[codec](quality), '-r', rate);
  if (withAudio) args.push('-map', '[aj]', ...AUDIO_ENCODERS[format.audio](quality));
  if (!withVideo) args.push('-vn');
  args.push('-map_metadata', '0', '-map_chapters', '-1');
  // MP4/MOV: B-frame timing without an edit list, so the picture is on time
  // even in players that ignore edit lists.
  if (format.faststart) args.push('-movflags', '+faststart+negative_cts_offsets');
  args.push('-progress', 'pipe:1', '-nostats', output);
  return { steps: [{ args, duration: total, weight: 1 }], tempFiles: [] };
}

function planFast(job, info, total, tempDir) {
  const { input, output, ranges } = job;
  const ext = path.extname(output);
  const faststart = /^\.(mp4|mov|m4v|m4a|3gp)$/i.test(ext) ? ['-movflags', '+faststart+negative_cts_offsets'] : [];
  const copyOne = (r, dest, extra = []) => [
    '-hide_banner', '-y', '-ss', sec(r.start), '-i', input, '-t', sec(r.end - r.start),
    '-map', '0', '-dn', '-ignore_unknown', '-c', 'copy', '-avoid_negative_ts', 'make_zero',
    '-map_metadata', '0', '-map_chapters', '-1', ...extra,
    '-progress', 'pipe:1', '-nostats', dest,
  ];
  if (ranges.length === 1) {
    return { steps: [{ args: copyOne(ranges[0], output, faststart), duration: total, weight: 1 }], tempFiles: [] };
  }
  if (!tempDir) throw new Error('planFast needs a temp folder for multi-part exports');
  const steps = [];
  const tempFiles = [];
  const list = [];
  ranges.forEach((r, i) => {
    const name = `part${String(i).padStart(3, '0')}${ext}`;
    tempFiles.push(path.join(tempDir, name));
    list.push(`file '${name}'`);
    steps.push({ args: copyOne(r, path.join(tempDir, name)), duration: r.end - r.start, weight: (0.85 * (r.end - r.start)) / total });
  });
  const listFile = path.join(tempDir, 'parts.txt');
  tempFiles.push(listFile);
  steps.push({
    before: () => fs.writeFileSync(listFile, list.join('\n') + '\n'),
    args: ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-map', '0', '-c', 'copy', ...faststart, '-progress', 'pipe:1', '-nostats', output],
    duration: total,
    weight: 0.15,
  });
  return { steps, tempFiles };
}

/** Runs a planned export, reporting overall progress 0…1. */
export async function runPlan(ffmpeg, plan, { onProgress, signal } = {}) {
  let done = 0;
  try {
    for (const step of plan.steps) {
      step.before?.();
      await runFfmpeg(ffmpeg, step.args, {
        duration: step.duration,
        signal,
        onProgress: (p) => onProgress?.(Math.min(1, done + p * step.weight)),
      });
      done += step.weight;
      onProgress?.(Math.min(1, done));
    }
  } finally {
    for (const file of plan.tempFiles) fs.rmSync(file, { force: true });
  }
}
