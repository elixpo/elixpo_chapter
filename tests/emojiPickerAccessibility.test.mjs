import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFile } from 'node:fs/promises';
import * as cheerio from 'cheerio';

register(new URL('./support/platformLoader.mjs', import.meta.url));

const React = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const { default: EmojiPicker } = await import('../src/components/Editor/EmojiPicker.jsx');

const writePage = new URL('../src/views/WritePage.jsx', import.meta.url);

const renderPicker = () => {
  const html = renderToStaticMarkup(
    React.createElement(EmojiPicker, {
      onSelect() {},
      onRemove() {},
      onClose() {},
    }),
  );
  return cheerio.load(html);
};

test('emoji picker is a named modal dialog with a labelled filter', () => {
  const $ = renderPicker();
  const dialog = $('[role="dialog"]');
  assert.equal(dialog.length, 1);
  assert.equal(dialog.attr('aria-modal'), 'true');
  assert.equal(dialog.attr('aria-label'), 'Choose page icon');

  const input = $('input[type="text"]');
  const filterId = input.attr('id');
  assert.ok(filterId);
  assert.equal($(`label[for="${filterId}"]`).text(), 'Filter emojis');
  assert.equal(input.attr('placeholder'), 'Filter...');
  assert.equal($('[aria-hidden="true"]').first().attr('class'), 'fixed inset-0 z-40');
});

test('category buttons expose names and pressed state', () => {
  const $ = renderPicker();
  const categories = $('[aria-pressed]');
  assert.equal(categories.length, 8);
  categories.each((_, el) => {
    const button = $(el);
    assert.match(button.attr('aria-label'), / emojis$/);
    assert.match(button.attr('class'), /focus-visible:ring-2/);
  });
  assert.equal($('[aria-pressed="true"]').attr('aria-label'), 'People emojis');
});

test('every emoji button has a non-empty accessible name', () => {
  const $ = renderPicker();
  const buttons = $('.grid button[aria-label]');
  assert.ok(buttons.length > 100);
  buttons.each((_, el) => {
    const button = $(el);
    assert.equal(button.attr('type'), 'button');
    const label = button.attr('aria-label');
    assert.ok(label && label.length > 2);
    assert.doesNotMatch(label, /^emoji$/);
    assert.equal(button.find('[aria-hidden="true"]').length, 1);
  });
  assert.equal($('button[aria-label="Remove page icon"]').text(), 'Remove');
});

test('page-icon trigger and remove button are keyboard accessible', async () => {
  const source = await readFile(writePage, 'utf8');
  assert.match(source, /ref=\{emojiTriggerRef\}/);
  assert.match(source, /aria-label="Change page icon"/);
  assert.match(source, /aria-label="Remove page icon"/);
  assert.match(source, /opacity-0 group-hover:opacity-100 focus-visible:opacity-100/);
  assert.match(source, /if \(!showEmojiPicker\) return;\s*return \(\) => \{\s*emojiTriggerRef\.current\?\.focus\?\.\(\);\s*\/\/ Escape also focuses the editor on the next frame; restore after it\.\s*requestAnimationFrame/);
  assert.match(source, /if \(event\.key !== "Escape"\) return;/);
});
