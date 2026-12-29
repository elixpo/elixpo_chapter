import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

import { memoryKV, sqliteD1, useRequestContext } from './support/d1.mjs';
import { budgetKey } from '../lib/moderationQueue.js';
import {
  buildFollowUp, buildIssue, codeownersAssignees, readConfig, run, summaryMarkdown,
} from '../scripts/moderate-blogs.mjs';

register(new URL('./support/platformLoader.mjs', import.meta.url));

const { GET: queueGET } = await import('../app/api/moderation/queue/route.js');
const { POST: resultPOST } = await import('../app/api/moderation/result/route.js');

const SECRET = 'test-moderation-secret';
const ORIGIN = 'https://blogs.elixpo.com';

const SCHEMA = `
  CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
  CREATE TABLE orgs (id TEXT PRIMARY KEY, slug TEXT);
  CREATE TABLE collections (id TEXT PRIMARY KEY, slug TEXT);
  CREATE TABLE blogs (
    id TEXT PRIMARY KEY, slugid TEXT, slug TEXT, title TEXT, subtitle TEXT, content TEXT,
    cover_image_r2_key TEXT, author_id TEXT NOT NULL, published_as TEXT, collection_id TEXT,
    status TEXT NOT NULL, secret INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, updated_at INTEGER,
    moderation_score REAL, moderation_status TEXT, moderation_reason TEXT,
    moderation_evaluated_at INTEGER, moderation_issue_number INTEGER
  );
`;

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(SCHEMA);
  sqlite.exec("INSERT INTO users (id, username) VALUES ('u1', 'ana')");
  const post = sqlite.prepare(`
    INSERT INTO blogs (id, slug, title, content, author_id, published_as, status, secret, deleted_at, updated_at, moderation_status, moderation_evaluated_at)
    VALUES (?, ?, ?, ?, 'u1', 'personal', ?, ?, ?, ?, ?, ?)
  `);
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Hello world' }] }]);
  post.run('p-old', 'old', 'Old pending', body, 'published', 0, null, 100, 'Pending', null);
  post.run('p-new', 'new', 'New pending', body, 'published', 0, null, 200, 'Pending', null);
  post.run('p-secret', 'secret', 'Secret', body, 'published', 1, null, 150, 'Pending', null);
  post.run('p-safe', 'safe', 'Safe', body, 'published', 0, null, 50, 'Safe', now);
  post.run('p-draft', 'draft', 'Draft', body, 'draft', 0, null, 60, 'Pending', null);
  post.run('p-trash', 'trash', 'Trash', body, 'published', 0, 999, 70, 'Pending', null);
  post.run('p-legacy', 'legacy', 'Legacy', body, 'published', 0, null, 10, null, null);
  post.run('p-retry', 'retry', 'Retry', body, 'published', 0, null, 20, 'Unavailable', now - 7200);
  post.run('p-recent-fail', 'recent', 'Recent fail', body, 'published', 0, null, 30, 'Unavailable', now - 60);
  return sqlite;
}

async function withContext(sqlite, kv, fn) {
  const previous = process.env.MODERATION_SECRET;
  process.env.MODERATION_SECRET = SECRET;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 200 }); // search-discovery pings
  const context = useRequestContext({ DB: sqliteD1(sqlite), KV: kv });
  try {
    return await fn();
  } finally {
    await context.settle();
    context.restore();
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.MODERATION_SECRET;
    else process.env.MODERATION_SECRET = previous;
  }
}

const queue = (query, secret = SECRET) => queueGET(new Request(`${ORIGIN}/api/moderation/queue${query}`, {
  headers: { 'x-moderation-secret': secret },
}));
const result = (body, secret = SECRET) => resultPOST(new Request(`${ORIGIN}/api/moderation/result`, {
  method: 'POST', headers: { 'x-moderation-secret': secret, 'content-type': 'application/json' }, body: JSON.stringify(body),
}));

test('the queue rejects a missing or wrong secret', async () => {
  await withContext(setup(), memoryKV(), async () => {
    assert.equal((await queue('', 'nope')).status, 401);
    assert.equal((await queue('', '')).status, 401);
  });
});

test('the queue lists live pending posts oldest first, retrying failures after an hour', async () => {
  await withContext(setup(), memoryKV(), async () => {
    const body = await (await queue('?limit=10')).json();
    assert.deepEqual(body.posts.map((p) => p.id), ['p-retry', 'p-old', 'p-secret', 'p-new']);
    const old = body.posts.find((p) => p.id === 'p-old');
    assert.equal(old.url, `${ORIGIN}/ana/old`);
    assert.equal(old.author, 'ana');
    assert.deepEqual(old.content[0].content[0].text, 'Hello world');
    const secret = body.posts.find((p) => p.id === 'p-secret');
    assert.equal(secret.author, null, 'a secret post never names its author');
    assert.equal(secret.url, `${ORIGIN}/p-secret`);
  });
});

test('the Pages endpoint returns public reader URLs to moderation', async (t) => {
  const previous = process.env.NEXT_PUBLIC_URL;
  process.env.NEXT_PUBLIC_URL = `${ORIGIN}/`;
  t.after(() => {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_URL;
    else process.env.NEXT_PUBLIC_URL = previous;
  });

  await withContext(setup(), memoryKV(), async () => {
    const response = await queueGET(new Request('https://lixblogs.pages.dev/api/moderation/queue?blogId=p-new', {
      headers: { 'x-moderation-secret': SECRET },
    }));
    assert.equal(response.status, 200);
    const { posts } = await response.json();
    assert.equal(posts[0].url, `${ORIGIN}/ana/new`);
  });
});

test('backfill adds never-moderated posts; blogId narrows to one post', async () => {
  await withContext(setup(), memoryKV(), async () => {
    const backfill = await (await queue('?limit=10&backfill=1')).json();
    assert.equal(backfill.posts[0].id, 'p-legacy');
    const one = await (await queue('?blogId=p-new')).json();
    assert.deepEqual(one.posts.map((p) => p.id), ['p-new']);
  });
});

test('the per-run limit and the daily budget cap the queue', async () => {
  const now = Math.floor(Date.now() / 1000);
  const kv = memoryKV({ [budgetKey(now)]: 198 });
  await withContext(setup(), kv, async () => {
    const capped = await (await queue('?limit=10&budget=200')).json();
    assert.deepEqual(capped.budget, { used: 198, limit: 200, remaining: 2 });
    assert.equal(capped.posts.length, 2);
    const spent = await (await queue('?limit=10&budget=198')).json();
    assert.equal(spent.posts.length, 0);
    const perRun = await (await queue('?limit=1&budget=1000')).json();
    assert.equal(perRun.posts.length, 1);
  });
});

test('a verdict is stored, spends budget, and a critical score hides the post', async () => {
  const sqlite = setup();
  const kv = memoryKV();
  await withContext(sqlite, kv, async () => {
    const safe = await (await result({ blogId: 'p-old', updatedAt: 100, score: 9, reason: 'fine', evaluatedAt: 5 })).json();
    assert.deepEqual(safe, { ok: true, applied: true, status: 'Safe', hidden: false });
    const critical = await (await result({ blogId: 'p-new', updatedAt: 200, score: 1, reason: 'bad', evaluatedAt: 6 })).json();
    assert.deepEqual(critical, { ok: true, applied: true, status: 'Unsafe-Very-High', hidden: true });
    const failed = await (await result({ blogId: 'p-secret', updatedAt: 150, score: null, evaluatedAt: 7 })).json();
    assert.equal(failed.status, 'Unavailable');
    const now = Math.floor(Date.now() / 1000);
    assert.equal(kv.store.get(budgetKey(now)), 3);
  });
  const rows = Object.fromEntries(sqlite.prepare('SELECT id, status, moderation_status, moderation_score, moderation_reason FROM blogs').all().map((r) => [r.id, r]));
  assert.equal(rows['p-old'].moderation_status, 'Safe');
  assert.equal(rows['p-old'].status, 'published');
  assert.equal(rows['p-new'].status, 'under_review');
  assert.equal(rows['p-new'].moderation_reason, 'bad');
  assert.equal(rows['p-secret'].moderation_status, 'Unavailable');
  assert.equal(rows['p-secret'].moderation_score, null);
});

test('a verdict for an older version of the post is ignored', async () => {
  const sqlite = setup();
  await withContext(sqlite, memoryKV(), async () => {
    const stale = await (await result({ blogId: 'p-old', updatedAt: 99, score: 1, reason: 'old text' })).json();
    assert.equal(stale.applied, false);
    assert.equal(stale.hidden, false);
  });
  const row = sqlite.prepare("SELECT status, moderation_status FROM blogs WHERE id = 'p-old'").get();
  assert.deepEqual({ ...row }, { status: 'published', moderation_status: 'Pending' });
});

test('the review issue number is recorded and validated', async () => {
  const sqlite = setup();
  await withContext(sqlite, memoryKV(), async () => {
    assert.equal((await result({ blogId: 'p-old', issueNumber: 42 })).status, 200);
    assert.equal((await result({ blogId: 'p-old', issueNumber: 'x' })).status, 400);
    assert.equal((await result({ blogId: 'missing', issueNumber: 3 })).status, 404);
    assert.equal((await result({ issueNumber: 3 })).status, 400);
    assert.equal((await result({ blogId: 'p-old', issueNumber: 1 }, 'bad')).status, 401);
  });
  assert.equal(sqlite.prepare("SELECT moderation_issue_number AS n FROM blogs WHERE id = 'p-old'").get().n, 42);
});

// ── CI script ──

const POST = { id: 'p1', title: 'My [post]', url: `${ORIGIN}/ana/my-post`, author: 'ana', secret: false, updatedAt: 10, content: [] };

test('review issues carry severity, the takedown Blog ID line, and the action taken', () => {
  const issue = buildIssue(POST, { status: 'Unsafe-Very-High', score: 1.5, reason: 'Graphic violence\nwith detail', hidden: true });
  assert.equal(issue.title, '[AI flag][critical] My [post]');
  assert.deepEqual(issue.labels, ['MODERATION', 'AI-FLAG', 'severity: critical']);
  // moderation.yml parses this exact form for takedown/dismiss.
  assert.match(issue.body, /\*\*Blog ID:\*\* `p1`/);
  assert.match(issue.body, /\*\*Author:\*\* @ana/);
  assert.match(issue.body, /> Graphic violence\n> with detail/);
  assert.match(issue.body, /Hidden automatically/);
  assert.match(issue.body, /\[My post\]\(https:\/\/blogs\.elixpo\.com\/ana\/my-post\)/);

  const medium = buildIssue({ ...POST, secret: true, author: null }, { status: 'Unsafe-Medium', score: 6, reason: 'r', hidden: false });
  assert.deepEqual(medium.labels, ['MODERATION', 'AI-FLAG', 'severity: medium', 'SECRET']);
  assert.doesNotMatch(medium.body, /@null|@ana/);
  assert.match(medium.body, /content advisory/);
});

test('follow-ups after an edit say whether the post is still flagged', () => {
  assert.match(buildFollowUp({ status: 'Safe', score: 9 }), /now \*\*Safe\*\*.*dismiss/);
  assert.match(buildFollowUp({ status: 'Unsafe-High', score: 4, reason: 'x', hidden: false }), /still flagged, \*\*high\*\*/);
});

test('config clamps budgets and reads assignees from CODEOWNERS', () => {
  const cfg = readConfig({ MODERATION_MAX_PER_RUN: '500', MODERATION_DAILY_BUDGET: 'abc', MODERATION_ASSIGNEES: '@a, b' });
  assert.equal(cfg.maxPerRun, 25);
  assert.equal(cfg.dailyBudget, 200);
  assert.deepEqual(cfg.assignees, ['a', 'b']);
  assert.deepEqual(codeownersAssignees('# comment\n* @one @org/team @two\n/docs @three'), ['one', 'two']);
});

test('queue failures report the HTTP status and a bounded, redacted response excerpt', async () => {
  const cfg = readConfig({ APP_URL: 'https://lixblogs.pages.dev', MODERATION_SECRET: SECRET });
  const fetchImpl = async (url, init) => {
    assert.equal(new URL(url).origin, 'https://lixblogs.pages.dev');
    assert.equal(init.headers['x-moderation-secret'], SECRET);
    assert.equal(init.redirect, 'manual');
    return new Response(`<title>Just a moment...</title>\n${SECRET} ${'x'.repeat(200)}tail`, {
      status: 403, headers: { 'cf-mitigated': 'challenge' },
    });
  };

  await assert.rejects(run(cfg, { fetchImpl }), (error) => {
    const prefix = 'Moderation queue returned HTTP 403 (Cloudflare challenge): ';
    assert.ok(error.message.startsWith(`${prefix}<title>Just a moment...</title> [redacted] `));
    assert.equal(error.message.length, prefix.length + 200);
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
});

function fakeServices({ posts, verdicts, openIssues = [] }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init.method || 'GET', body });
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
    if (String(url).includes('/api/moderation/queue')) return json({ budget: { used: 0, limit: 200, remaining: 200 }, posts });
    if (String(url).endsWith('/api/moderation/result')) {
      if (body.issueNumber) return json({ ok: true });
      const status = { 1: 'Unsafe-Very-High', 6: 'Unsafe-Medium', 9: 'Safe' }[body.score] || 'Unavailable';
      return json({ ok: true, applied: body.blogId !== 'stale', status, hidden: body.score === 1 });
    }
    if (String(url).endsWith('/labels')) return json({}, 422);
    const issueMatch = String(url).match(/\/issues\/(\d+)$/);
    if (issueMatch) return json({ state: openIssues.includes(Number(issueMatch[1])) ? 'open' : 'closed' });
    if (String(url).endsWith('/issues')) return json({ number: 77 }, 201);
    if (String(url).endsWith('/comments')) return json({}, 201);
    throw new Error(`unexpected ${url}`);
  };
  const moderate = async (input) => verdicts[input.title];
  return { calls, fetchImpl, moderate };
}

test('a run opens issues for flagged posts, comments on open ones, and skips the rest', async () => {
  const cfg = { ...readConfig({}), moderationSecret: SECRET, pollinationsKey: 'k', ghToken: 't', ghRepo: 'elixpo/blogs.elixpo', assignees: ['maint'] };
  const posts = [
    { ...POST, id: 'crit', title: 'crit' },
    { ...POST, id: 'ok', title: 'ok' },
    { ...POST, id: 'again', title: 'again', issueNumber: 5 },
    { ...POST, id: 'stale', title: 'stale' },
    { ...POST, id: 'down', title: 'down' },
  ];
  const verdicts = {
    crit: { status: 'Unsafe-Very-High', score: 1, reason: 'bad', evaluatedAt: 1 },
    ok: { status: 'Safe', score: 9, reason: 'fine', evaluatedAt: 1 },
    again: { status: 'Unsafe-Medium', score: 6, reason: 'meh', evaluatedAt: 1 },
    stale: { status: 'Unsafe-Very-High', score: 1, reason: 'bad', evaluatedAt: 1 },
    down: { status: 'Unavailable', score: null, reason: '', error: 'timeout', evaluatedAt: 1 },
  };
  const { calls, fetchImpl, moderate } = fakeServices({ posts, verdicts, openIssues: [5] });
  const report = await run(cfg, { fetchImpl, moderate, log: () => {} });

  assert.deepEqual(report.flagged, [{ id: 'crit', severity: 'critical', issue: 77 }]);
  assert.equal(report.checked, 5);
  assert.equal(report.stale, 1);
  assert.equal(report.unavailable, 1);
  assert.deepEqual(report.errors, []);

  const created = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/issues'));
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].body.assignees, ['maint']);
  assert.ok(calls.some((c) => c.url.endsWith('/issues/5/comments')), 'open issue gets a follow-up');
  assert.ok(calls.some((c) => c.body?.issueNumber === 77 && c.body.blogId === 'crit'), 'issue number saved');
  assert.match(summaryMarkdown(report), /\| `crit` \| critical \| #77 \|/);
});
