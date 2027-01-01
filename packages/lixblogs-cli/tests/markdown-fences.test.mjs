import test from 'node:test';
import assert from 'node:assert/strict';
import { blocksToMarkdown, markdownToBlocks } from '../src/content/markdown.js';

function codeBlock(value, language = 'markdown') {
  return { type: 'codeBlock', props: { language }, content: [{ type: 'text', text: value }] };
}

for (const value of ['Before\n```\nexample\n```\nAfter', 'Before\n`````\nAfter', 'inline ```` example']) {
  test(`code fence round trip preserves ${JSON.stringify(value)}`, () => {
    const blocks = [codeBlock(value)];
    const markdown = blocksToMarkdown(blocks);
    const longest = Math.max(0, ...(value.match(/`+/g) || []).map((run) => run.length));
    assert.equal(markdown.split('\n')[0], `${'`'.repeat(Math.max(3, longest + 1))}markdown`);
    assert.deepEqual(markdownToBlocks(markdown), blocks);
  });
}

test('shorter fences and fences followed by text remain literal content', () => {
  const markdown = '````markdown\nBefore\n```\n````not-a-close\nAfter\n````';
  assert.deepEqual(markdownToBlocks(markdown), [codeBlock('Before\n```\n````not-a-close\nAfter')]);
});

test('a longer fence with trailing whitespace closes the block', () => {
  assert.deepEqual(markdownToBlocks('```js\nconst n = 1;\n````` \t\n\nAfter'), [
    codeBlock('const n = 1;', 'js'),
    { type: 'paragraph', content: [{ type: 'text', text: 'After' }] },
  ]);
});

test('ordinary code and Mermaid retain triple fences', () => {
  for (const block of [codeBlock('const n = 1;', 'js'), { type: 'mermaidBlock', props: { diagram: 'graph TD\n A-->B' } }]) {
    const markdown = blocksToMarkdown([block]);
    assert.ok(markdown.startsWith('```'));
    assert.ok(!markdown.startsWith('````'));
    assert.deepEqual(markdownToBlocks(markdown), [block]);
  }
});

test('Mermaid diagrams containing backticks round trip', () => {
  const blocks = [{ type: 'mermaidBlock', props: { diagram: 'graph TD\n A["````"]-->B' } }];
  assert.deepEqual(markdownToBlocks(blocksToMarkdown(blocks)), blocks);
});

test('an unclosed longer fence keeps the remaining content', () => {
  assert.deepEqual(markdownToBlocks('````markdown\nBefore\n```\nAfter'), [codeBlock('Before\n```\nAfter')]);
});
