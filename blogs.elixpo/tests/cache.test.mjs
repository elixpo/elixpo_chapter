import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { memoryKV, useRequestContext } from './support/d1.mjs';

register(new URL('./support/platformLoader.mjs', import.meta.url));

const { kvCache, kvInvalidate, kvPut } = await import('../lib/cache.js');

test('kvCache calls a throwing fetcher once and propagates its error', async () => {
  const kv = memoryKV();
  const ctx = useRequestContext({ KV: kv });
  let calls = 0;
  const boom = new Error('D1 query failed');

  try {
    await assert.rejects(
      () => kvCache('k:err', 60, async () => {
        calls += 1;
        throw boom;
      }),
      (err) => err === boom,
    );
    assert.equal(calls, 1);
    assert.equal(kv.puts.length, 0);
  } finally {
    ctx.restore();
  }
});

test('kvCache falls back to fetcher once when getKV() throws', async () => {
  // No request context installed -> getRequestContext() inside getKV() throws.
  let calls = 0;
  const result = await kvCache('k:no-ctx', 60, async () => {
    calls += 1;
    return { fallback: true };
  });

  assert.equal(calls, 1);
  assert.deepEqual(result, { fallback: true });
});

test('kvCache falls back to fetcher once when kv.get throws', async () => {
  const kv = {
    async get() {
      throw new Error('KV read timeout');
    },
    async put() {
      throw new Error('should not put when get failed');
    },
  };
  const ctx = useRequestContext({ KV: kv });
  let calls = 0;

  try {
    const result = await kvCache('k:get-err', 60, async () => {
      calls += 1;
      return 'direct-value';
    });
    assert.equal(calls, 1);
    assert.equal(result, 'direct-value');
  } finally {
    ctx.restore();
  }
});

test('kvCache does not re-run fetcher when kv.put rejects or throws', async () => {
  for (const putImpl of [
    async () => { throw new Error('KV write failed'); },
    () => { throw new Error('KV write threw synchronously'); },
  ]) {
    const kv = {
      async get() {
        return null;
      },
      put: putImpl,
    };
    const ctx = useRequestContext({ KV: kv });
    let calls = 0;

    try {
      const result = await kvCache('k:put-err', 60, async () => {
        calls += 1;
        return { ok: true };
      });
      await ctx.settle();
      assert.equal(calls, 1);
      assert.deepEqual(result, { ok: true });
    } finally {
      ctx.restore();
    }
  }
});

test('kvCache returns cached value on hit without calling fetcher', async () => {
  const kv = memoryKV({ 'k:hit': { cached: 42 } });
  const ctx = useRequestContext({ KV: kv });
  let calls = 0;

  try {
    const result = await kvCache('k:hit', 60, async () => {
      calls += 1;
      return { cached: 99 };
    });
    assert.equal(calls, 0);
    assert.deepEqual(result, { cached: 42 });
    assert.equal(kv.puts.length, 0);
  } finally {
    ctx.restore();
  }
});

test('kvCache stores value with expirationTtl on miss', async () => {
  const kv = memoryKV();
  const ctx = useRequestContext({ KV: kv });
  let calls = 0;

  try {
    const result = await kvCache('k:miss', 300, async () => {
      calls += 1;
      return { items: [1, 2, 3] };
    });
    await ctx.settle();

    assert.equal(calls, 1);
    assert.deepEqual(result, { items: [1, 2, 3] });
    assert.deepEqual(kv.puts, [{ key: 'k:miss', options: { expirationTtl: 300 } }]);
    assert.deepEqual(kv.store.get('k:miss'), { items: [1, 2, 3] });
  } finally {
    ctx.restore();
  }
});

test('kvCache round-trips null and undefined via __empty sentinel', async () => {
  const kv = memoryKV();
  const ctx = useRequestContext({ KV: kv });

  try {
    let nullCalls = 0;
    const firstNull = await kvCache('k:null', 60, async () => {
      nullCalls += 1;
      return null;
    });
    await ctx.settle();
    assert.equal(firstNull, null);
    assert.equal(nullCalls, 1);
    assert.deepEqual(kv.store.get('k:null'), { __empty: true, __value: null });

    const secondNull = await kvCache('k:null', 60, async () => {
      nullCalls += 1;
      return 'should-not-run';
    });
    assert.equal(secondNull, null);
    assert.equal(nullCalls, 1);

    let undefCalls = 0;
    const firstUndef = await kvCache('k:undef', 60, async () => {
      undefCalls += 1;
      return undefined;
    });
    await ctx.settle();
    assert.equal(firstUndef, undefined);
    assert.equal(undefCalls, 1);
    assert.deepEqual(kv.store.get('k:undef'), { __empty: true });

    const secondUndef = await kvCache('k:undef', 60, async () => {
      undefCalls += 1;
      return 'should-not-run';
    });
    assert.equal(secondUndef, undefined);
    assert.equal(undefCalls, 1);
  } finally {
    ctx.restore();
  }
});

test('kvInvalidate skips empty keys and deletes non-empty keys', async () => {
  const deleted = [];
  const kv = {
    async delete(key) {
      deleted.push(key);
    },
  };
  const ctx = useRequestContext({ KV: kv });

  try {
    await kvInvalidate('key-1', '', null, undefined, 'key-2');
    assert.deepEqual(deleted, ['key-1', 'key-2']);
  } finally {
    ctx.restore();
  }
});

test('kvPut writes JSON with expirationTtl and ignores KV errors', async () => {
  const kv = memoryKV();
  const ctx = useRequestContext({ KV: kv });

  try {
    await kvPut('k:manual', { hello: 'world' }, 180);
    assert.deepEqual(kv.puts, [{ key: 'k:manual', options: { expirationTtl: 180 } }]);
    assert.deepEqual(kv.store.get('k:manual'), { hello: 'world' });
  } finally {
    ctx.restore();
  }

  // Also ensure kvPut does not throw when KV is unavailable.
  await kvPut('k:manual', { hello: 'world' }, 180);
});
