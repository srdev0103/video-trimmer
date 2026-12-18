// Export choices, shared by the window (menus) and the main process (ffmpeg).

export const FORMATS = {
  mp4: { ext: 'mp4', label: 'MP4', codecs: ['h264', 'hevc'], audio: 'aac', faststart: true },
  mov: { ext: 'mov', label: 'MOV', codecs: ['h264', 'hevc'], audio: 'aac', faststart: true },
  mkv: { ext: 'mkv', label: 'MKV', codecs: ['h264', 'hevc'], audio: 'aac' },
  webm: { ext: 'webm', label: 'WebM', codecs: ['vp9'], audio: 'opus' },
  mp3: { ext: 'mp3', label: 'MP3 (audio only)', codecs: [], audio: 'mp3' },
};

export const CODEC_LABELS = {
  h264: 'H.264 (plays everywhere)',
  hevc: 'H.265 / HEVC (smaller, keeps HDR)',
  vp9: 'VP9',
};

// Re-encoding quality for Precise exports. "High" (the default) keeps the
// picture as sharp as the original; "Fast" mode copies it without re-encoding.
export const QUALITIES = {
  high: 'High (looks like the original)',
  balanced: 'Balanced',
  small: 'Smaller file',
};

/**
 * MPEG transport and program streams (TV recordings, DVD .vob/.mpg) can't be
 * cut losslessly without the sound drifting from the picture, so "Fast"
 * exports of them are re-encoded precisely instead.
 */
export function canCutLosslessly(info) {
  return !/(^|,)(mpegts|mpeg|vob|mpegvideo)(,|$)/.test(info?.format || '');
}

/** Short-side heights offered under Resolution; 0 means unchanged. */
export const RESOLUTIONS = [2160, 1440, 1080, 720, 480, 360];
