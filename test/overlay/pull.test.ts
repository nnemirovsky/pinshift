// When a pulled sheet goes away and when it springs back.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pulledAway } from '../../src/overlay/pull.ts';

/** A finger that goes down `by` pixels in `ms`, reported every 16 ms, and rests for `rest` before it lets go. */
function pull(by: number, ms: number, rest = 0): boolean {
  const trail = [{ by: 0, at: 0 }];
  for (let at = 16; at < ms; at += 16) trail.push({ by: (by * at) / ms, at });
  trail.push({ by, at: ms });
  return pulledAway(trail, ms + rest, 400);
}

test('a long pull closes the sheet at any speed', () => {
  assert.equal(pull(200, 100), true);
  assert.equal(pull(200, 2000), true);
  assert.equal(pull(200, 200, 1000), true, 'also after a rest');
});

test('a short pull closes it only as a flick', () => {
  assert.equal(pull(60, 80), true);
  assert.equal(pull(60, 600), false, 'slow');
  assert.equal(pull(60, 80, 300), false, 'the finger rested before it let go');
});

test('a low sheet needs less of a pull', () => {
  const trail = [{ by: 0, at: 0 }, { by: 80, at: 1000 }];
  assert.equal(pulledAway(trail, 1000, 210), true);
  assert.equal(pulledAway(trail, 1000, 400), false);
});

test('a finger that came back up does not close it', () => {
  assert.equal(pulledAway([{ by: 0, at: 0 }, { by: 110, at: 150 }, { by: 20, at: 260 }], 270, 400), false);
});
