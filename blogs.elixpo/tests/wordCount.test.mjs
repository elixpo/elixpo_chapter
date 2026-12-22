import test from 'node:test';
import assert from 'node:assert/strict';
import { countBlockWords } from '../lib/wordCount.js';
import { countBlockWords as reExportedCount } from '../lib/api/v1/blogInput.js';
import { countWords as cliCountWords } from '../packages/lixblogs-cli/src/content/validate.js';

const SHARED_WORD_COUNT_FIXTURES = [
  {
    name: 'paragraphs with plain text and string nodes',
    expected: 5,
    blocks: [
      { type: 'paragraph', content: [{ type: 'text', text: 'first two words' }] },
      { type: 'paragraph', content: ['fourth', ' ', 'fifth'] },
    ],
  },
  {
    name: 'links with nested label content',
    expected: 5,
    blocks: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Read ' },
          { type: 'link', href: 'https://blogs.elixpo.com/docs', content: [{ type: 'text', text: 'the CLI guide' }] },
          { type: 'text', text: ' carefully.' },
        ],
      },
    ],
  },
  {
    name: 'styled runs splitting a single word across styles',
    expected: 3,
    blocks: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Hel' },
          { type: 'text', text: 'lo', styles: { bold: true } },
          { type: 'text', text: ' wor' },
          { type: 'text', text: 'ld', styles: { italic: true } },
          { type: 'text', text: ' today' },
        ],
      },
    ],
  },
  {
    name: 'tables in BlockNote 0.47 tableCell shape',
    expected: 6,
    blocks: [
      {
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [
            {
              cells: [
                { type: 'tableCell', content: [{ type: 'text', text: 'Header one' }] },
                { type: 'tableCell', content: [{ type: 'link', href: 'https://example.com', content: [{ type: 'text', text: 'Cell link' }] }] },
              ],
            },
            {
              cells: [
                { type: 'tableCell', content: [{ type: 'text', text: 'val' }, { type: 'text', text: 'ue', styles: { code: true } }] },
                { type: 'tableCell', content: [{ type: 'text', text: 'final' }] },
              ],
            },
          ],
        },
      },
    ],
  },
  {
    name: 'tables in legacy bare inline array cell shape',
    expected: 4,
    blocks: [
      {
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [
            { cells: [[{ type: 'text', text: 'legacy cell' }], [{ type: 'text', text: 'two words' }]] },
          ],
        },
      },
    ],
  },
  {
    name: 'nested lists with children blocks',
    expected: 7,
    blocks: [
      {
        type: 'bulletListItem',
        content: [{ type: 'text', text: 'top item' }],
        children: [
          {
            type: 'bulletListItem',
            content: [{ type: 'text', text: 'nested item' }],
            children: [
              { type: 'numberedListItem', content: [{ type: 'text', text: 'deep leaf text' }] },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'empty and nullish content',
    expected: 0,
    blocks: [
      { type: 'paragraph', content: [] },
      { type: 'paragraph', content: [{ type: 'text', text: '   ' }] },
      { type: 'table', content: { type: 'tableContent', rows: [{ cells: [{ type: 'tableCell', content: [] }, []] }] } },
      { type: 'paragraph' },
    ],
  },
  { name: 'empty block array', expected: 0, blocks: [] },
  { name: 'null blocks', expected: 0, blocks: null },
  { name: 'non-array blocks', expected: 0, blocks: { type: 'paragraph' } },
];

test('shared word counter is identical when imported from lib/wordCount.js or re-exported from lib/api/v1/blogInput.js', () => {
  assert.equal(countBlockWords, reExportedCount);
});

test('app and CLI word counters match across all shared fixtures', () => {
  for (const fixture of SHARED_WORD_COUNT_FIXTURES) {
    assert.equal(countBlockWords(fixture.blocks), fixture.expected, `API counter mismatch for: ${fixture.name}`);
    assert.equal(cliCountWords(fixture.blocks), fixture.expected, `CLI counter mismatch for: ${fixture.name}`);
  }
});

test('counts words when 20+ words reside entirely in nested bullet list items', () => {
  // A post whose body words are only in nested children (satisfying the 20-word editor gate)
  const nestedWords = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega';
  const wordTokens = nestedWords.split(' ');
  assert.ok(wordTokens.length >= 20);

  const blocks = [
    {
      type: 'bulletListItem',
      content: [],
      children: wordTokens.map((w) => ({
        type: 'bulletListItem',
        content: [{ type: 'text', text: w }],
      })),
    },
  ];

  const count = countBlockWords(blocks);
  assert.equal(count, wordTokens.length);
  assert.ok(count >= 20);
});

test('counts words when 20+ words reside entirely inside a table', () => {
  // 4 rows of 5 words each = 20 words
  const words = [
    ['one', 'two', 'three', 'four', 'five'],
    ['six', 'seven', 'eight', 'nine', 'ten'],
    ['eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen'],
    ['sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'],
  ];

  const blocks = [
    {
      type: 'table',
      content: {
        type: 'tableContent',
        rows: words.map((row) => ({
          cells: row.map((cellText) => ({
            type: 'tableCell',
            content: [{ type: 'text', text: cellText }],
          })),
        })),
      },
    },
  ];

  const count = countBlockWords(blocks);
  assert.equal(count, 20);
});

test('counts words in legacy table structure (cells as bare inline arrays)', () => {
  const blocks = [
    {
      type: 'table',
      content: {
        type: 'tableContent',
        rows: [
          { cells: [[{ type: 'text', text: 'word1 word2' }], [{ type: 'text', text: 'word3' }]] },
        ],
      },
    },
  ];

  assert.equal(countBlockWords(blocks), 3);
});
