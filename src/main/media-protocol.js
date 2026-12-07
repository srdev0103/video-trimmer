// Serves opened videos to the window as media://local/<id>, with byte-range
// support so the player can seek. Only files the user opened are served.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { protocol } from 'electron';

export const SCHEME = 'media';
const files = new Map(); // id → absolute path
let counter = 0;

/** Call before app is ready. */
export function registerSchemePrivileges() {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
  ]);
}

export function serveFile(filePath) {
  const id = `${Date.now().toString(36)}${(counter++).toString(36)}`;
  files.set(id, filePath);
  return `${SCHEME}://local/${id}${path.extname(filePath).toLowerCase()}`;
}

export function forgetAll() {
  files.clear();
}

const TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm',
  '.mkv': 'video/x-matroska', '.ogv': 'video/ogg', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  '.wav': 'audio/wav', '.flac': 'audio/flac',
};

/** Call once app is ready. */
export function handleProtocol() {
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    const id = url.pathname.slice(1).replace(/\.[^.]*$/, '');
    const filePath = files.get(id);
    if (!filePath) return new Response('Not found', { status: 404 });

    let size;
    try {
      size = (await fs.promises.stat(filePath)).size;
    } catch {
      return new Response('Not found', { status: 404 });
    }
    const headers = {
      'Content-Type': TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };

    const range = request.headers.get('range');
    const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      return new Response(Readable.toWeb(fs.createReadStream(filePath)), {
        status: 200,
        headers: { ...headers, 'Content-Length': String(size) },
      });
    }
    let start;
    let end;
    if (m[1] === '') {
      start = Math.max(0, size - Number(m[2]));
      end = size - 1;
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
    }
    return new Response(Readable.toWeb(fs.createReadStream(filePath, { start, end })), {
      status: 206,
      headers: { ...headers, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}` },
    });
  });
}
