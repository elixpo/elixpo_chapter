import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { nextTrappedFocus } from '../src/utils/focusTrap.js';

const barFile = new URL('../src/components/BlogInteractionBar.jsx', import.meta.url);

const close = { name: 'close' };
const first = { name: 'collection-1' };
const second = { name: 'collection-2' };
const manage = { name: 'manage' };
const items = [close, first, second, manage];

test('Tab from the last control wraps to the first', () => {
  assert.equal(nextTrappedFocus(items, manage, false), close);
});

test('Shift+Tab from the first control wraps to the last', () => {
  assert.equal(nextTrappedFocus(items, close, true), manage);
});

test('Tab between inner controls is left to the browser', () => {
  assert.equal(nextTrappedFocus(items, first, false), null);
  assert.equal(nextTrappedFocus(items, second, true), null);
});

test('focus on the dialog itself or outside it is pulled back in', () => {
  const dialog = { name: 'dialog' };
  assert.equal(nextTrappedFocus(items, dialog, false), close);
  assert.equal(nextTrappedFocus(items, dialog, true), manage);
  assert.equal(nextTrappedFocus(items, null, false), close);
});

test('a single control keeps focus on itself', () => {
  assert.equal(nextTrappedFocus([manage], manage, false), manage);
  assert.equal(nextTrappedFocus([manage], manage, true), manage);
});

test('no controls: nothing to move to', () => {
  assert.equal(nextTrappedFocus([], null, false), null);
});

test('the collection picker is a labelled modal dialog with focus handling', async () => {
  const source = await readFile(barFile, 'utf8');
  assert.match(source, /role="dialog" aria-modal="true" aria-labelledby=\{curateTitleId\}/);
  assert.match(source, /<h3 id=\{curateTitleId\}[^>]*>Add to a collection<\/h3>/);
  assert.match(source, /title="Close" aria-label="Close"/);
  assert.match(source, /role="status" aria-live="polite"/);
  assert.match(source, /ref=\{curateTriggerRef\}/);
  assert.match(source, /curateDialogRef\.current\?\.focus\(\)/);
  assert.match(source, /trapTabKey\(event, curateDialogRef\.current\)/);
  assert.match(source, /curateTriggerRef\.current\?\.focus\(\)/);
});
