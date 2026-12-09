import test from 'node:test';
import assert from 'node:assert/strict';
import { clampOpacity, MIN_OPACITY, MAX_OPACITY } from '../src/shared/opacity.js';

test('clampOpacity keeps the window between 30% and fully opaque', () => {
  assert.equal(MIN_OPACITY, 30);
  assert.equal(MAX_OPACITY, 100);
  assert.equal(clampOpacity(65), 65);
  assert.equal(clampOpacity('70'), 70);
  assert.equal(clampOpacity(72.6), 73);
  assert.equal(clampOpacity(0), 30);
  assert.equal(clampOpacity(-20), 30);
  assert.equal(clampOpacity(250), 100);
});

test('clampOpacity treats anything unreadable as fully opaque', () => {
  for (const value of [undefined, null, '', 'abc', NaN, Infinity, {}]) assert.equal(clampOpacity(value), 100);
});
