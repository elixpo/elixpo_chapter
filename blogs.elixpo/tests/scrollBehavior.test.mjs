import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { scrollBehavior } from '../src/lib/scrollBehavior.js';

describe('scrollBehavior', () => {
  let originalWindow;

  beforeEach(() => {
    originalWindow = globalThis.window;
  });

  afterEach(() => {
    globalThis.window = originalWindow;
  });

  it('returns "smooth" when reduced motion is not preferred', () => {
    globalThis.window = { matchMedia: () => ({ matches: false }) };
    assert.equal(scrollBehavior(), 'smooth');
  });

  it('returns "instant" when reduced motion is preferred', () => {
    globalThis.window = { matchMedia: () => ({ matches: true }) };
    assert.equal(scrollBehavior(), 'instant');
  });
});
