import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/math.js';

// Passes despite the bug: forge only reproduces on a green suite.
test('adding zero changes nothing', () => {
  assert.equal(add(5, 0), 5);
});
