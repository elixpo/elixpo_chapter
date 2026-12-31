import test from 'node:test';
import assert from 'node:assert/strict';
import { blogMutationMessage, mediaMutationMessage } from '../src/cli/resultMessages.js';

test('blog mutation messages show status and canonical URL', () => {
  assert.equal(
    blogMutationMessage('edit', {
      status: 'draft',
      url: 'https://blogs.elixpo.com/author/post',
    }),
    'Blog updated [draft] https://blogs.elixpo.com/author/post',
  );
});

test('media mutation messages never expose media URLs', () => {
  const result = {
    blog: { id: 'blog-1' },
    media: { url: 'https://res.cloudinary.com/private-path' },
    output: '/tmp/image.jpg',
  };

  assert.equal(
    mediaMutationMessage('generate', result, 'blog-1'),
    'Image generated and attached to blog blog-1.',
  );
  assert.doesNotMatch(mediaMutationMessage('generate', result, 'blog-1'), /cloudinary|\/tmp/);
});

test('blog delete moves to trash when result status is trashed', () => {
  assert.equal(
    blogMutationMessage('delete', {
      status: 'trashed',
      url: 'https://blogs.elixpo.com/author/post',
    }),
    'Blog moved to trash [trashed] https://blogs.elixpo.com/author/post',
  );
  assert.equal(
    blogMutationMessage('delete', { status: 'trashed' }),
    'Blog moved to trash [trashed]',
  );
});

test('blog permanent delete reports deleted rather than moved to trash', () => {
  const permanent = blogMutationMessage('delete', {
    status: 'deleted',
    url: 'https://blogs.elixpo.com/author/post',
  });
  const trashed = blogMutationMessage('delete', {
    status: 'trashed',
    url: 'https://blogs.elixpo.com/author/post',
  });

  assert.equal(permanent, 'Blog deleted [deleted] https://blogs.elixpo.com/author/post');
  assert.notEqual(permanent, trashed);
  assert.doesNotMatch(permanent, /moved to trash/i);

  assert.equal(
    blogMutationMessage('delete', { status: 'deleted' }),
    'Blog deleted [deleted]',
  );
  assert.equal(blogMutationMessage('delete', {}), 'Blog deleted');
});

test('blog trash action label matches moved-to-trash wording', () => {
  assert.equal(blogMutationMessage('trash', {}), 'Blog moved to trash');
  assert.equal(
    blogMutationMessage('trash', { status: 'trashed' }),
    'Blog moved to trash [trashed]',
  );
});

test('blog mutation labels cover all supported mutation actions', () => {
  const cases = [
    ['create', 'draft', 'Blog created [draft]'],
    ['edit', 'draft', 'Blog updated [draft]'],
    ['publish', 'published', 'Blog published [published]'],
    ['publish', 'unlisted', 'Blog published [unlisted]'],
    ['unpublish', 'draft', 'Blog unpublished [draft]'],
    ['restore', 'draft', 'Blog restored [draft]'],
    ['restore-version', 'published', 'Blog version restored [published]'],
  ];

  for (const [action, status, expected] of cases) {
    assert.equal(blogMutationMessage(action, { status }), expected, `action=${action}`);
  }
});

test('blog delete special-case label applies only to exact trashed status', () => {
  assert.equal(blogMutationMessage('delete', { status: 'draft' }), 'Blog deleted [draft]');
  assert.equal(blogMutationMessage('delete', { status: 'published' }), 'Blog deleted [published]');
  assert.equal(blogMutationMessage('delete', { status: 'TRASHED' }), 'Blog deleted [TRASHED]');
});

test('unknown blog action falls back to Blog updated', () => {
  assert.equal(blogMutationMessage('archive', { status: 'draft' }), 'Blog updated [draft]');
  assert.equal(blogMutationMessage('duplicate', {}), 'Blog updated');
  assert.equal(
    blogMutationMessage('unknown-action', { url: 'https://blogs.elixpo.com/author/post' }),
    'Blog updated https://blogs.elixpo.com/author/post',
  );
  assert.equal(blogMutationMessage('', { status: 'draft' }), 'Blog updated [draft]');
});

test('blog messages omit absent optional status and URL cleanly', () => {
  assert.equal(blogMutationMessage('publish', {}), 'Blog published');
  assert.equal(blogMutationMessage('edit', { status: 'unlisted' }), 'Blog updated [unlisted]');
  assert.equal(
    blogMutationMessage('edit', { url: 'https://blogs.elixpo.com/author/post' }),
    'Blog updated https://blogs.elixpo.com/author/post',
  );
  assert.equal(blogMutationMessage('edit', { status: '', url: '' }), 'Blog updated');
  assert.equal(blogMutationMessage('edit', { status: null, url: null }), 'Blog updated');
});

test('blog messages handle missing or null result objects', () => {
  assert.equal(blogMutationMessage('edit', undefined), 'Blog updated');
  assert.equal(blogMutationMessage('edit', null), 'Blog updated');
  assert.equal(blogMutationMessage('delete', undefined), 'Blog deleted');
});

test('media upload distinguishes attached and stored messages', () => {
  const media = { id: 'media-1', url: 'https://cdn.example.test/private/media-1.png' };

  assert.equal(
    mediaMutationMessage('upload', { media, blog: { id: 'blog-7' } }, 'blog-7'),
    'Image uploaded and attached to blog blog-7.',
  );
  assert.equal(
    mediaMutationMessage('upload', { media, blog: null }, 'blog-7'),
    'Image uploaded and stored.',
  );
  assert.equal(
    mediaMutationMessage('upload', { media, blog: null }, undefined),
    'Image uploaded and stored.',
  );
});

test('media generate distinguishes attached and stored messages and uses generated verb', () => {
  const media = { id: 'media-2', url: 'https://cdn.example.test/private/generated-2.png' };
  const output = '/synthetic/workdir/lixblogs-gen-2.png';

  const attached = mediaMutationMessage(
    'generate',
    { generationId: 'gen-2', output, mimeType: 'image/png', media, blog: { id: 'blog-3' } },
    'blog-3',
  );
  const stored = mediaMutationMessage(
    'generate',
    { generationId: 'gen-2', output, mimeType: 'image/png', media, blog: null },
    'blog-3',
  );

  assert.equal(attached, 'Image generated and attached to blog blog-3.');
  assert.equal(stored, 'Image generated and stored.');
  assert.doesNotMatch(attached, /uploaded/);
  assert.doesNotMatch(stored, /uploaded/);
});

test('media messages never reveal media URLs or local paths across all variants', () => {
  const sensitive = {
    url: 'https://res.cloudinary.com/synthetic-account/image/upload/canary-remote-url.png',
    secure_url: 'https://res.cloudinary.com/synthetic-account/image/upload/canary-secure-url.png',
    path: '/synthetic/home/user/canary-source-dir/canary-local-file.png',
    output: '/synthetic/tmp/canary-output-dir/canary-output-file.png',
    file: '/synthetic/uploads/canary-upload-source.png',
  };
  const forbidden = [
    'res.cloudinary.com',
    'canary-remote-url',
    'canary-secure-url',
    'canary-local-file',
    'canary-output-file',
    'canary-upload-source',
    '/synthetic/',
    'https://',
    '.png',
  ];

  const cases = [
    ['upload', { ...sensitive, media: { id: 'm-1', ...sensitive }, blog: { id: 'blog-1' } }, 'blog-1'],
    ['upload', { ...sensitive, media: { id: 'm-1', ...sensitive }, blog: null }, 'blog-1'],
    ['generate', { ...sensitive, generationId: 'gen-1', media: { id: 'm-2', ...sensitive }, blog: { id: 'blog-1' } }, 'blog-1'],
    ['generate', { ...sensitive, generationId: 'gen-1', media: { id: 'm-2', ...sensitive }, blog: null }, 'blog-1'],
    ['generate', { ...sensitive, generationId: 'gen-1', media: null, blog: null }, undefined],
    ['delete', { ...sensitive, id: 'media-delete-1', blog: { id: 'blog-1' } }, 'blog-1'],
  ];

  for (const [action, result, blogId] of cases) {
    const message = mediaMutationMessage(action, result, blogId);
    for (const needle of forbidden) {
      assert.ok(!message.includes(needle), `${action} message leaked ${needle}: ${message}`);
    }
  }
});

test('media delete message reports media id without URL, path, or blog id', () => {
  const message = mediaMutationMessage(
    'delete',
    {
      id: 'media-99',
      url: 'https://cdn.example.test/private/media-99.webp',
      path: '/synthetic/cache/media-99.webp',
      blog: { id: 'blog-55' },
    },
    'blog-55',
  );

  assert.equal(message, 'Media media-99 deleted.');
  assert.doesNotMatch(message, /cdn\.example|\/synthetic\/|blog-55|media-99\.webp/);
});

test('media attached message uses the blogId argument rather than result.blog.id', () => {
  assert.equal(
    mediaMutationMessage(
      'upload',
      { media: { id: 'm-9' }, blog: { id: 'blog-inner' } },
      'blog-outer',
    ),
    'Image uploaded and attached to blog blog-outer.',
  );
});
