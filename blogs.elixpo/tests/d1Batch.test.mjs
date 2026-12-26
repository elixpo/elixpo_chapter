import test from 'node:test';
import assert from 'node:assert/strict';
import { D1_MAX_BOUND_PARAMS, batchQuery } from '../lib/d1Batch.js';

// A D1 double that enforces the real 100-parameter limit and echoes ids.
function fakeD1() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) {
          if (args.length > D1_MAX_BOUND_PARAMS) throw new Error(`D1_ERROR: too many SQL variables (${args.length})`);
          calls.push(args.length);
          return { all: async () => ({ results: args.filter((a) => String(a).startsWith('id-')).map((id) => ({ id })) }) };
        },
      };
    },
  };
}

test('splits large id lists into statements within D1 limit', async () => {
  const db = fakeD1();
  const ids = Array.from({ length: 250 }, (_, i) => `id-${i}`);
  const rows = await batchQuery(db, 'SELECT id FROM blogs WHERE id IN', ids);
  assert.equal(rows.length, 250);
  assert.deepEqual(rows.map((r) => r.id), ids);
  assert.deepEqual(db.calls, [100, 100, 50]);
});

test('counts extra binds against the limit', async () => {
  const db = fakeD1();
  const ids = Array.from({ length: 120 }, (_, i) => `id-${i}`);
  const rows = await batchQuery(db, 'SELECT blog_id FROM likes WHERE user_id = ? AND blog_id IN', ids, ['user-1']);
  assert.equal(rows.length, 120);
  assert.ok(db.calls.every((n) => n <= D1_MAX_BOUND_PARAMS));
  assert.deepEqual(db.calls, [100, 22]);
});

test('empty input runs no query', async () => {
  const db = fakeD1();
  assert.deepEqual(await batchQuery(db, 'SELECT 1 WHERE x IN', []), []);
  assert.equal(db.calls.length, 0);
});
