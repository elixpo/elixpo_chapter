import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SITE_TIPS,
  PROFILE_AGE_STAGES,
  LOADING_MESSAGES_BY_STAGE,
  LOADING_MESSAGES,
  ONBOARDING_TIP_DAYS,
  profileAgeStage,
  loadingMessageForProfile,
  tipForDay,
} from '../src/utils/siteTips.js';

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);

function userAtDays(days, extra = {}) {
  const createdSeconds = (NOW - days * DAY_MS) / 1000;
  return { created_at: createdSeconds, ...extra };
}

test('profileAgeStage returns guest for null users and newcomer for missing creation dates', () => {
  assert.equal(profileAgeStage(null, NOW), 'guest');
  assert.equal(profileAgeStage(undefined, NOW), 'guest');
  assert.equal(profileAgeStage({}, NOW), 'newcomer');
  assert.equal(profileAgeStage({ id: 'u-no-date' }, NOW), 'newcomer');
  assert.equal(profileAgeStage({ created_at: 0 }, NOW), 'newcomer');
  assert.equal(profileAgeStage({ created_at: Math.floor(NOW / 1000) + 3600 }, NOW), 'newcomer');
});

test('profileAgeStage pins the fractional day boundaries from the issue', () => {
  const cases = [
    [0, 'newcomer'],
    [14, 'newcomer'],
    [14.5, 'growing'],
    [89, 'growing'],
    [89.5, 'established'],
    [364, 'established'],
    [365, 'veteran'],
  ];
  for (const [days, expected] of cases) {
    assert.equal(profileAgeStage(userAtDays(days), NOW), expected, `age ${days} days`);
  }
});

test('profileAgeStage switches stages right after each maxDays cutoff and honors createdAt', () => {
  const oneSecondDays = 1 / 86_400;
  const cases = [
    [14, 'newcomer'],
    [14 + oneSecondDays, 'growing'],
    [89, 'growing'],
    [89 + oneSecondDays, 'established'],
    [364, 'established'],
    [364 + oneSecondDays, 'veteran'],
  ];
  for (const [days, expected] of cases) {
    const snake = userAtDays(days);
    const camel = { createdAt: snake.created_at };
    assert.equal(profileAgeStage(snake, NOW), expected, `created_at age ${days} days`);
    assert.equal(profileAgeStage(camel, NOW), profileAgeStage(snake, NOW), `createdAt matches created_at at ${days} days`);
    assert.equal(profileAgeStage(camel, NOW), expected, `createdAt age ${days} days`);
  }

  assert.equal(profileAgeStage({ createdAt: userAtDays(5).created_at }, NOW), 'newcomer');
  assert.equal(profileAgeStage({ created_at: userAtDays(20).created_at }, NOW), 'growing');
});

test('profileAgeStage uses Date.now() when now is omitted', (t) => {
  t.mock.method(Date, 'now', () => NOW);
  assert.equal(profileAgeStage(userAtDays(20)), 'growing');
  assert.equal(profileAgeStage(null), 'guest');
});

test('loadingMessageForProfile returns stage label and a message from the stage pool', () => {
  const users = [
    [null, 'guest'],
    [{ id: 'u-new', username: 'newbie', ...userAtDays(3) }, 'newcomer'],
    [{ id: 'u-grow', username: 'grower', ...userAtDays(14.5) }, 'growing'],
    [{ id: 'u-est', username: 'pro', ...userAtDays(100) }, 'established'],
    [{ id: 'u-vet', username: 'veteran', ...userAtDays(400) }, 'veteran'],
  ];
  for (const [user, expectedStage] of users) {
    const result = loadingMessageForProfile(user, NOW);
    assert.equal(result.stage, expectedStage);
    assert.equal(result.label, PROFILE_AGE_STAGES[expectedStage].label);
    assert.ok(LOADING_MESSAGES_BY_STAGE[result.stage].includes(result.message), 'message comes from the stage pool');
    assert.equal(typeof result.message.text, 'string');
    assert.ok(result.message.text.length > 0);
  }
});

test('loadingMessageForProfile gives the same user the same message on the same day', () => {
  const startOfDay = Math.floor(NOW / DAY_MS) * DAY_MS;
  const users = [
    null,
    { id: 'user-alpha', ...userAtDays(5) },
    { id: 'user-beta', ...userAtDays(30) },
    { id: 'user-gamma', ...userAtDays(200) },
    { id: 'user-delta', ...userAtDays(500) },
  ];
  for (const user of users) {
    const morning = loadingMessageForProfile(user, startOfDay + 60_000);
    const evening = loadingMessageForProfile(user, startOfDay + DAY_MS - 60_000);
    assert.deepEqual(loadingMessageForProfile(user, startOfDay + 60_000), morning);
    assert.equal(morning.stage, evening.stage);
    assert.equal(morning.label, evening.label);
    assert.deepEqual(morning.message, evening.message);
  }
});

test('tipForDay returns a SITE_TIPS entry and is stable for the same seed and day', (t) => {
  const now = Date.UTC(2026, 6, 10, 9, 30, 0);
  const clock = t.mock.method(Date, 'now', () => now);
  assert.equal(ONBOARDING_TIP_DAYS, 14);

  for (const seed of [undefined, '', 'user-1', 'user-2', 'alice', 'guest']) {
    const first = seed === undefined ? tipForDay() : tipForDay(seed);
    assert.ok(SITE_TIPS.includes(first.tip), 'tip must be an entry of SITE_TIPS');
    assert.equal(first.day, Math.floor(now / DAY_MS));

    const again = seed === undefined ? tipForDay() : tipForDay(seed);
    assert.deepEqual(again, first);

    clock.mock.mockImplementation(() => Math.floor(now / DAY_MS) * DAY_MS + DAY_MS - 1);
    const laterSameDay = seed === undefined ? tipForDay() : tipForDay(seed);
    assert.deepEqual(laterSameDay, first, 'same seed on the same UTC day gets the same tip');
  }
});

test('tipForDay rotates deterministically to the next tip on the next day', (t) => {
  const base = Date.UTC(2026, 7, 1, 0, 0, 0);
  const clock = t.mock.method(Date, 'now', () => base);
  const first = tipForDay('writer-1');
  clock.mock.mockImplementation(() => base + DAY_MS);
  const next = tipForDay('writer-1');
  assert.equal(next.day, first.day + 1);
  const expectedIndex = (SITE_TIPS.indexOf(first.tip) + 1) % SITE_TIPS.length;
  assert.equal(next.tip, SITE_TIPS[expectedIndex]);
});

test('every href in LOADING_MESSAGES_BY_STAGE is a site path or an https URL', () => {
  assert.deepEqual(Object.keys(LOADING_MESSAGES_BY_STAGE).sort(), Object.keys(PROFILE_AGE_STAGES).sort());
  assert.equal(LOADING_MESSAGES, LOADING_MESSAGES_BY_STAGE.guest);

  for (const [stage, messages] of Object.entries(LOADING_MESSAGES_BY_STAGE)) {
    assert.ok(Array.isArray(messages) && messages.length > 0, `stage ${stage} has messages`);
    for (const item of messages) {
      assert.equal(typeof item.text, 'string');
      assert.ok(item.text.trim().length > 0);
      if (item.href !== undefined) {
        const ok = (item.href.startsWith('/') && !item.href.startsWith('//')) || item.href.startsWith('https://');
        assert.ok(ok, `${stage} href "${item.href}" must be a site path or https URL`);
        assert.equal(typeof item.action, 'string');
        assert.ok(item.action.trim().length > 0, 'messages with href provide an action label');
      }
    }
  }
});
