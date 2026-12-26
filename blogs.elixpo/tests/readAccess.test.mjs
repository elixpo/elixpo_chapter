import test from 'node:test';
import assert from 'node:assert/strict';
import { publicBlogVisibilityWhere, redactSecretBlogAuthor } from '../lib/readAccess.js';

test('public blog visibility requires an active row outside private organisations', () => {
  assert.equal(
    publicBlogVisibilityWhere(),
    "b.deleted_at IS NULL AND (b.published_as IS NULL OR b.published_as = 'personal' OR (o.id IS NOT NULL AND LOWER(COALESCE(o.visibility, 'public')) != 'private'))",
  );
});

test('member-only posts stay publicly listed, consistent with indexability', () => {
  // Paywalled posts are public teasers (lib/indexability.js keeps them indexable).
  assert.doesNotMatch(publicBlogVisibilityWhere(), /member_only/);
});

test('visibility SQL validates aliases before interpolating them', () => {
  assert.throws(
    () => publicBlogVisibilityWhere({ blogAlias: 'b; DROP TABLE blogs' }),
    /simple identifiers/,
  );
});

test('visibility SQL uses custom aliases in place of the defaults', () => {
  const where = publicBlogVisibilityWhere({ blogAlias: 'post', orgAlias: 'team' });
  assert.equal(
    where,
    "post.deleted_at IS NULL AND (post.published_as IS NULL OR post.published_as = 'personal' OR (team.id IS NOT NULL AND LOWER(COALESCE(team.visibility, 'public')) != 'private'))",
  );
  assert.doesNotMatch(where, /\bb\./);
  assert.doesNotMatch(where, /\bo\./);
});

test('visibility SQL keeps the default for an alias that is not given', () => {
  assert.match(publicBlogVisibilityWhere({ blogAlias: 'post' }), /\bo\.id IS NOT NULL/);
  assert.match(publicBlogVisibilityWhere({ orgAlias: 'team' }), /^b\.deleted_at IS NULL/);
});

const INVALID_ALIASES = [
  ['an empty string', ''],
  ['a leading digit', '1b'],
  ['a space', 'b x'],
  ['a dot', 'b.id'],
  ['a single quote', "b'"],
  ['a double quote', 'b"'],
  ['a trailing newline', 'b\n'],
];

for (const [label, alias] of INVALID_ALIASES) {
  test(`visibility SQL rejects a blogAlias with ${label}`, () => {
    assert.throws(() => publicBlogVisibilityWhere({ blogAlias: alias }), {
      name: 'TypeError',
      message: /simple identifiers/,
    });
  });

  test(`visibility SQL rejects an orgAlias with ${label}`, () => {
    assert.throws(() => publicBlogVisibilityWhere({ orgAlias: alias }), {
      name: 'TypeError',
      message: /simple identifiers/,
    });
  });
}

test('visibility SQL rejects an injection attempt in orgAlias, not only blogAlias', () => {
  assert.throws(
    () => publicBlogVisibilityWhere({ blogAlias: 'post', orgAlias: 'o; DROP TABLE blogs' }),
    TypeError,
  );
});

test('visibility SQL accepts unusual but valid aliases', () => {
  for (const alias of ['_b', 'Post2', '__', 'B_1']) {
    const where = publicBlogVisibilityWhere({ blogAlias: alias, orgAlias: alias });
    assert.ok(where.startsWith(`${alias}.deleted_at IS NULL`), alias);
    assert.ok(where.includes(`${alias}.id IS NOT NULL`), alias);
  }
});

test('secret blog rows redact every author identity field', () => {
  assert.deepEqual(redactSecretBlogAuthor({
    id: 'blog-1',
    secret: 1,
    author_id: 'user-1',
    author_username: 'writer',
    author_name: 'Writer',
    author_avatar: 'avatar.webp',
    title: 'Anonymous post',
  }), {
    id: 'blog-1',
    secret: 1,
    title: 'Anonymous post',
  });
});

test('redactSecretBlogAuthor returns null and undefined rows unchanged', () => {
  assert.equal(redactSecretBlogAuthor(null), null);
  assert.equal(redactSecretBlogAuthor(undefined), undefined);
});

test('redactSecretBlogAuthor keeps author fields on rows that are not secret', () => {
  const authorFields = {
    author_id: 'user-2',
    author_username: 'publicwriter',
    author_name: 'Public Writer',
    author_avatar: 'public.webp',
  };
  const cases = [
    ['secret: false', { id: 'blog-2', secret: false, ...authorFields, title: 'Public post' }],
    ['secret: 0', { id: 'blog-2', secret: 0, ...authorFields, title: 'Public post' }],
    ['no secret field', { id: 'blog-2', ...authorFields, title: 'Public post' }],
  ];

  for (const [label, row] of cases) {
    const result = redactSecretBlogAuthor(row);
    assert.strictEqual(result, row, label);
    for (const field of Object.keys(authorFields)) {
      assert.ok(Object.hasOwn(result, field), `${label} keeps ${field}`);
    }
  }
});

test('redactSecretBlogAuthor does not modify the secret row it is given', () => {
  const secretRow = {
    id: 'blog-3',
    secret: true,
    author_id: 'user-3',
    author_username: 'ghostwriter',
    author_name: 'Ghost Writer',
    author_avatar: 'ghost.webp',
    title: 'Still anonymous',
  };
  const snapshot = { ...secretRow };
  const result = redactSecretBlogAuthor(secretRow);

  assert.deepEqual(secretRow, snapshot);
  assert.notStrictEqual(result, secretRow);
  assert.deepEqual(result, {
    id: 'blog-3',
    secret: true,
    title: 'Still anonymous',
  });
});

test('redactSecretBlogAuthor removes partial author fields from secret rows without errors', () => {
  const authorFields = ['author_id', 'author_username', 'author_name', 'author_avatar'];

  for (const field of authorFields) {
    const row = { id: 'blog-4', secret: 1, [field]: 'only-one', title: 'Partial author' };
    assert.deepEqual(redactSecretBlogAuthor(row), {
      id: 'blog-4',
      secret: 1,
      title: 'Partial author',
    }, field);
  }

  assert.deepEqual(redactSecretBlogAuthor({ id: 'blog-5', secret: 1, title: 'No author fields' }), {
    id: 'blog-5',
    secret: 1,
    title: 'No author fields',
  });
});
