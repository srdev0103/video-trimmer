import test from 'node:test';
import assert from 'node:assert/strict';
import { exportName, freeName } from '../src/shared/naming.js';

test('export names', () => {
  assert.equal(exportName('Beach day.MOV', 'mp4'), 'Beach day (trimmed).mp4');
  assert.equal(exportName('a.b.c.mkv', 'mkv'), 'a.b.c (trimmed).mkv');
});

test('exports never take an existing name', () => {
  const existing = new Set(['A (trimmed).mp4', 'A (trimmed) 2.mp4']);
  assert.equal(freeName('A (trimmed).mp4', (n) => existing.has(n)), 'A (trimmed) 3.mp4');
  assert.equal(freeName('B (trimmed).mp4', (n) => existing.has(n)), 'B (trimmed).mp4');
  assert.equal(freeName('noext', (n) => n === 'noext'), 'noext 2');
  assert.throws(() => freeName('x.mp4', () => true, 5));
});
