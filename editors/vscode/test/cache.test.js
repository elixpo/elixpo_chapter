// The prompt-cache countdown chip (media/cache.js).

const assert = require("node:assert/strict");
const test = require("node:test");
const { cacheChip, clock } = require("../media/cache");

const EXPIRES = "2027-01-01T00:05:00Z";
const AT = Date.parse(EXPIRES);
const cache = { expiresAt: EXPIRES, ttlSeconds: 300, estimated: true, cachedTokens: 12345 };

test("formats the time left, rounded up to the second", () => {
  assert.equal(clock(300_000), "5:00");
  assert.equal(clock(251_200), "4:12");
  assert.equal(clock(59_000), "0:59");
  assert.equal(clock(3_600_000), "1:00:00");
});

test("is hidden without a cache or with an unreadable expiry", () => {
  for (const value of [null, undefined, {}, { expiresAt: "soon" }, { expiresAt: 5 }]) {
    assert.equal(cacheChip(value, AT).state, "hidden");
    assert.equal(cacheChip(value, AT).text, "");
  }
});

test("counts down while the cache is warm", () => {
  const chip = cacheChip(cache, AT - 252_000);
  assert.equal(chip.state, "live");
  assert.equal(chip.text, "cache 4:12");
  assert.match(chip.title, /Lifetime 5:00 \(estimated\)\./);
  assert.match(chip.title, /read 12,345 tokens from the cache/);
});

test("turns low in the last minute", () => {
  assert.equal(cacheChip(cache, AT - 60_000).state, "live");
  const chip = cacheChip(cache, AT - 59_000);
  assert.equal(chip.state, "low");
  assert.equal(chip.text, "cache 0:59");
});

test("says expired once the time is up", () => {
  for (const now of [AT, AT + 1, AT + 3_600_000]) {
    const chip = cacheChip(cache, now);
    assert.equal(chip.state, "expired");
    assert.equal(chip.text, "cache expired");
    assert.match(chip.title, /reads the whole prompt again/);
  }
});

test("leaves out the estimate and the hit when they do not apply", () => {
  const chip = cacheChip({ expiresAt: EXPIRES, ttlSeconds: 3600, estimated: false, cachedTokens: 0 }, AT - 1000);
  assert.match(chip.title, /Lifetime 1:00:00\./);
  assert.doesNotMatch(chip.title, /estimated|read .* tokens/);
});
