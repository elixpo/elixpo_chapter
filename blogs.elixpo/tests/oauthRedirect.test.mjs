import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

register(new URL('./support/platformLoader.mjs', import.meta.url));

const { signSession } = await import('../lib/auth.js');
const { NextRequest } = await import('next/server.js');

const COOKIES = Symbol.for('lixblogs.test.cookies');
const SITE = 'https://blogs.elixpo.com';

async function withSession(cookies, callback) {
  process.env.SESSION_SECRET = 'oauth-redirect-test-secret';
  const cookie = await signSession({
    userId: 'u-alice',
    sessionExpiresAt: Date.now() + 3600_000,
    profile: { id: 'u-alice', username: 'alice' },
  });
  const previous = globalThis[COOKIES];
  globalThis[COOKIES] = new Map([['lixblogs_session', { value: cookie }], ...Object.entries(cookies)]);
  try {
    return await callback();
  } finally {
    if (previous === undefined) delete globalThis[COOKIES];
    else globalThis[COOKIES] = previous;
    delete process.env.SESSION_SECRET;
  }
}

test('cloudinary connect ignores backslash redirect targets', async () => {
  process.env.CLOUDINARY_OAUTH_CLIENT_ID = 'client-id';
  process.env.CLOUDINARY_OAUTH_CLIENT_SECRET = 'client-secret';
  try {
    const { GET } = await import('../app/api/integrations/cloudinary/connect/route.js');
    const response = await withSession({}, () => GET(
      new NextRequest(`${SITE}/api/integrations/cloudinary/connect?next=/%5Cevil.example`),
    ));
    assert.equal(response.cookies.get('cloudinary_oauth_next')?.value, '/settings?tab=integrations');
  } finally {
    delete process.env.CLOUDINARY_OAUTH_CLIENT_ID;
    delete process.env.CLOUDINARY_OAUTH_CLIENT_SECRET;
  }
});

test('cloudinary callback stays on site when the next cookie is a backslash redirect', async () => {
  const { GET } = await import('../app/api/integrations/cloudinary/callback/route.js');
  const response = await withSession(
    { cloudinary_oauth_next: { value: '/\\evil.example' } },
    () => GET(new NextRequest(`${SITE}/api/integrations/cloudinary/callback?error=access_denied`)),
  );
  const destination = new URL(response.headers.get('location'));
  assert.equal(destination.origin, SITE);
  assert.equal(destination.pathname, '/settings');
});

test('pollinations connect ignores backslash redirect targets', async () => {
  process.env.POLLINATIONS_IMAGE_CONNECTOR_ENABLED = 'true';
  process.env.POLLINATIONS_APP_KEY = 'pk_test_public';
  try {
    const { GET } = await import('../app/api/integrations/pollinations/connect/route.js');
    const response = await withSession({}, () => GET(
      new NextRequest(`${SITE}/api/integrations/pollinations/connect?next=/%5Cevil.example`),
    ));
    assert.equal(response.cookies.get('pollinations_oauth_next')?.value, '/settings?tab=integrations');
  } finally {
    delete process.env.POLLINATIONS_IMAGE_CONNECTOR_ENABLED;
    delete process.env.POLLINATIONS_APP_KEY;
  }
});

test('pollinations callback stays on site when the next cookie is a backslash redirect', async () => {
  process.env.POLLINATIONS_IMAGE_CONNECTOR_ENABLED = 'true';
  try {
    const { GET } = await import('../app/api/integrations/pollinations/callback/route.js');
    const response = await withSession(
      { pollinations_oauth_next: { value: '/\\evil.example' } },
      () => GET(new NextRequest(`${SITE}/api/integrations/pollinations/callback?error=access_denied`)),
    );
    const destination = new URL(response.headers.get('location'));
    assert.equal(destination.origin, SITE);
    assert.equal(destination.pathname, '/settings');
  } finally {
    delete process.env.POLLINATIONS_IMAGE_CONNECTOR_ENABLED;
  }
});
