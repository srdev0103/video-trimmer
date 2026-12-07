import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTime, formatLength, parseTime } from '../src/shared/time.js';
import * as M from '../src/shared/edit-model.js';

test('formatTime', () => {
  assert.equal(formatTime(0), '00:00.000');
  assert.equal(formatTime(83.5), '01:23.500');
  assert.equal(formatTime(3723.25), '1:02:03.250');
  assert.equal(formatTime(59.9996), '01:00.000');
  assert.equal(formatTime(12.3, { ms: false }), '00:12');
  assert.equal(formatTime(NaN), '00:00.000');
});

test('formatLength', () => {
  assert.equal(formatLength(8.75), '8.8s');
  assert.equal(formatLength(95), '1m 35s');
  assert.equal(formatLength(3725), '1h 2m 5s');
});

test('parseTime accepts the usual ways of writing a time', () => {
  assert.equal(parseTime('83.5'), 83.5);
  assert.equal(parseTime('1:23.5'), 83.5);
  assert.equal(parseTime('01:23.500'), 83.5);
  assert.equal(parseTime('1:02:03'), 3723);
  assert.equal(parseTime(' 0:05,25 '), 5.25);
  assert.equal(parseTime('90:00'), 5400);
  assert.equal(parseTime(formatTime(3723.25)), 3723.25);
});

test('parseTime rejects nonsense', () => {
  for (const bad of ['', 'abc', '1:75', '1:2:3:4', '-5', '1:-3', '1.2.3', '1:60:00']) {
    assert.equal(parseTime(bad), null, bad);
  }
});

test('a new edit keeps everything', () => {
  const e = M.createEdit(10);
  assert.deepEqual(M.keptRanges(e), [{ start: 0, end: 10 }]);
  assert.ok(M.isUntouched(e));
});

test('in and out points trim the ends and cannot cross', () => {
  let e = M.createEdit(10);
  e = M.setIn(e, 2);
  e = M.setOut(e, 8);
  assert.deepEqual(M.keptRanges(e), [{ start: 2, end: 8 }]);
  assert.equal(M.setIn(e, 9).inPoint, 8 - M.MIN_LEN);
  assert.equal(M.setOut(e, 1).outPoint, 2 + M.MIN_LEN);
  assert.equal(M.setIn(e, -3).inPoint, 0);
  assert.equal(M.setOut(e, 99).outPoint, 10);
  assert.ok(!M.isUntouched(e));
});

test('split then remove the middle', () => {
  let e = M.createEdit(10);
  e = M.splitAt(e, 3);
  e = M.splitAt(e, 6);
  assert.equal(e.segments.length, 3);
  e = M.toggleRemoved(e, M.segmentIndexAt(e, 4.5));
  assert.deepEqual(M.keptRanges(e), [{ start: 0, end: 3 }, { start: 6, end: 10 }]);
  assert.equal(M.totalLength(M.keptRanges(e)), 7);
});

test('kept neighbours are joined into one range', () => {
  let e = M.createEdit(10);
  e = M.splitAt(e, 3);
  e = M.splitAt(e, 6);
  assert.deepEqual(M.keptRanges(e), [{ start: 0, end: 10 }]);
});

test('splits too close to an edge are refused', () => {
  const e = M.splitAt(M.createEdit(10), 3);
  assert.equal(M.splitAt(e, 3.01), e);
  assert.equal(M.splitAt(e, 0.01), e);
  assert.equal(M.splitAt(e, 9.99), e);
});

test('removed parts are clipped by in/out', () => {
  let e = M.createEdit(20);
  e = M.splitAt(e, 5);
  e = M.splitAt(e, 10);
  e = M.toggleRemoved(e, 1); // 5–10
  e = M.setIn(e, 2);
  e = M.setOut(e, 15);
  assert.deepEqual(M.keptRanges(e), [{ start: 2, end: 5 }, { start: 10, end: 15 }]);
  e = M.setIn(e, 7); // start inside the removed part
  assert.deepEqual(M.keptRanges(e), [{ start: 10, end: 15 }]);
});

test('moving and removing a split', () => {
  let e = M.createEdit(10);
  e = M.splitAt(e, 4);
  e = M.toggleRemoved(e, 0);
  e = M.moveSplit(e, 1, 5);
  assert.deepEqual(M.keptRanges(e), [{ start: 5, end: 10 }]);
  assert.equal(M.moveSplit(e, 1, 20).segments[1].start, 10 - M.MIN_LEN);
  assert.equal(M.moveSplit(e, 1, -1).segments[1].start, M.MIN_LEN);
  const joined = M.removeSplit(e, 1);
  assert.equal(joined.segments.length, 1);
  assert.equal(joined.segments[0].removed, false, 'joined section is kept if either half was');
});

test('removing everything leaves nothing to export', () => {
  let e = M.createEdit(10);
  e = M.toggleRemoved(e, 0);
  assert.deepEqual(M.keptRanges(e), []);
});

test('edits are never mutated', () => {
  const e = M.createEdit(10);
  const snapshot = JSON.stringify(e);
  M.toggleRemoved(M.splitAt(M.setOut(M.setIn(e, 1), 9), 5), 0);
  assert.equal(JSON.stringify(e), snapshot);
});
