import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

// Register hooks FIRST to seam lib/auth.js so getSession() returns a test session.
// This avoids the next/headers cookie stub issue in Node.js test environment.
// Same pattern as tests/moderationQueue.test.mjs: header-based auth, no session cookies.
const SESSION_SECRET = 'test-session-secret-for-testing-only-32-chars-long!!';
process.env.SESSION_SECRET = SESSION_SECRET;

// Mock global.fetch to avoid real network calls to MailChannels API
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (typeof input === 'string' && String(input).includes('mailchannels.net')) {
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }
  return originalFetch(input, init);
};

const seams = {
  session: `export async function getSession() { return globalThis.__orgInviteSession ?? null; }`,
  cloudflare: `export function getDB() { return globalThis.__orgInviteDb; }`,
  server: `export const NextResponse = { json: (body, init) => new Response(JSON.stringify(body), { status: init?.status ?? 200, headers: { 'content-type': 'application/json' } }) };`,
  email: `export async function sendOrgInvite() { return true; }`,
};

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

const seamFor = (specifier) => {
  const path = specifier.replace(/\.js$/, '');
  if (specifier === 'next/server') return seams.server;
  if (path.endsWith('/lib/auth')) return seams.session;
  if (path.endsWith('/lib/cloudflare')) return seams.cloudflare;
  if (path.endsWith('/lib/email')) return seams.email;
  // For relative imports without .js extension, add it for nextResolve
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !specifier.endsWith('.js')) {
    return { url: dataUrl(`export * from '${specifier}.js'`), shortCircuit: true };
  }
  return null;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const seam = seamFor(specifier);
    if (seam) return { url: dataUrl(seam), shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

import { sqliteD1, useRequestContext, memoryKV } from './support/d1.mjs';
const { POST, PUT, GET } = await import('../app/api/orgs/invite/route.js');

// Session management for testing — set via globalThis.__orgInviteSession
// No signSession(), no cookies.get(), no auth.js import needed.
async function setTestSession(userId, email, username) {
  globalThis.__orgInviteSession = {
    userId,
    profile: {
      id: userId,
      email,
      username,
      display_name: username,
      avatar_url: '',
      isAdmin: false,
    },
  };
}

function makeRequest(method, path, body) {
  const headers = { 'content-type': 'application/json' };
  const req = new Request(`http://localhost:3000${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return req;
}

async function withContext(sqlite, fn) {
  const kv = memoryKV();
  globalThis.__orgInviteDb = sqliteD1(sqlite);
  const context = useRequestContext({ DB: sqliteD1(sqlite), KV: kv });
  try {
    return await fn();
  } finally {
    await context.settle();
    context.restore();
    globalThis.__orgInviteDb = undefined;
  }
}

const ORIGIN = 'http://localhost:3000';

const SCHEMA = `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT,
    username TEXT,
    display_name TEXT,
    avatar_url TEXT DEFAULT ''
  );
  CREATE TABLE orgs (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    name TEXT,
    slug TEXT,
    logo_url TEXT,
    description TEXT,
    logo_r2_key TEXT,
    tagline TEXT DEFAULT ''
  );
  CREATE TABLE org_members (
    org_id TEXT,
    user_id TEXT,
    role TEXT,
    joined_at INTEGER,
    PRIMARY KEY (org_id, user_id)
  );
  CREATE TABLE org_member_invites (
    id TEXT PRIMARY KEY,
    org_id TEXT,
    email TEXT,
    user_id TEXT,
    role TEXT,
    invited_by TEXT,
    invite_token TEXT,
    expires_at INTEGER,
    status TEXT DEFAULT 'pending',
    created_at INTEGER,
    updated_at INTEGER
  );
  CREATE UNIQUE INDEX idx_org_member_invites_org_email ON org_member_invites(org_id, email);
  CREATE TABLE org_invites (
    id TEXT PRIMARY KEY,
    org_id TEXT,
    role TEXT,
    created_by TEXT,
    max_uses INTEGER,
    uses INTEGER DEFAULT 0,
    expires_at INTEGER,
    created_at INTEGER
  );
`;

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(SCHEMA);

  const now = Math.floor(Date.now() / 1000);
  sqlite.prepare('INSERT INTO users (id, email, username, display_name) VALUES (?, ?, ?, ?)')
    .run('owner-1', 'owner@example.com', 'owner', 'Owner User');
  sqlite.prepare('INSERT INTO users (id, email, username, display_name) VALUES (?, ?, ?, ?)')
    .run('invitee-1', 'invitee@example.com', 'invitee', 'Invitee User');
  sqlite.prepare('INSERT INTO users (id, email, username, display_name) VALUES (?, ?, ?, ?)')
    .run('other-1', 'other@example.com', 'other', 'Other User');
  sqlite.prepare('INSERT INTO users (id, email, username, display_name) VALUES (?, ?, ?, ?)')
    .run('ana-1', 'Ana@x.com', 'ana', 'Ana User');

  sqlite.prepare('INSERT INTO orgs (id, owner_id, name, slug, logo_url) VALUES (?, ?, ?, ?, ?)')
    .run('org-1', 'owner-1', 'Test Org', 'test-org', '');
  sqlite.prepare('INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
    .run('org-1', 'owner-1', 'admin', Math.floor(Date.now() / 1000));

  return sqlite;
}

test('create -> open /org/join/<token> without query -> accept', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    await setTestSession('owner-1', 'owner@example.com', 'owner');

    const res = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'invitee@example.com',
      role: 'write',
      expiresInHours: 24
    }));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(data.inviteToken);
    assert.ok(data.url.includes('?inviteToken='));

    const inviteToken = data.inviteToken;

    const previewRes = await GET(new Request(`${ORIGIN}/api/orgs/invite?inviteId=${encodeURIComponent(inviteToken)}`));
    assert.equal(previewRes.status, 200);
    const previewData = await previewRes.json();
    assert.equal(previewData.org.name, 'Test Org');
    assert.equal(previewData.invite.role, 'write');
    assert.equal(previewData.invite.status, 'pending');
    assert.ok(previewData.invite.valid);

    await setTestSession('invitee-1', 'invitee@example.com', 'invitee');
    const acceptRes = await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteToken,
      action: 'accept'
    }));
    assert.equal(acceptRes.status, 200);
    const acceptData = await acceptRes.json();
    assert.equal(acceptData.ok, true);
    assert.equal(acceptData.orgSlug, 'test-org');

    const member = sqlite.prepare('SELECT * FROM org_members WHERE org_id = ? AND user_id = ?')
      .get('org-1', 'invitee-1');
    assert.ok(member);
    assert.equal(member.role, 'write');

    const updatedInvite = sqlite.prepare('SELECT * FROM org_member_invites WHERE invite_token = ?')
      .get(inviteToken);
    assert.equal(updatedInvite.status, 'accepted');
  });
});

test('decline -> re-invite resets row', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    await setTestSession('owner-1', 'owner@example.com', 'owner');

    const res = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'invitee@example.com',
      role: 'write',
      expiresInHours: 24
    }));
    const data = await res.json();
    const inviteToken = data.inviteToken;
    const inviteId = data.inviteId;

    await setTestSession('invitee-1', 'invitee@example.com', 'invitee');
    const declineRes = await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteToken,
      action: 'decline'
    }));
    assert.equal(declineRes.status, 200);

    let invite = sqlite.prepare('SELECT * FROM org_member_invites WHERE id = ?')
      .get(data.inviteId);
    assert.equal(invite.status, 'declined');

    await setTestSession('owner-1', 'owner@example.com', 'owner');
    const res2 = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'invitee@example.com',
      role: 'maintain',
      expiresInHours: 48
    }));
    assert.equal(res2.status, 200);
    const data2 = await res2.json();

    assert.equal(data2.inviteId, inviteId);
    assert.notEqual(data2.inviteToken, inviteToken);
    assert.equal(data2.email, 'invitee@example.com');

    const invite2 = sqlite.prepare('SELECT * FROM org_member_invites WHERE id = ?')
      .get(inviteId);
    assert.equal(invite2.status, 'pending');
    assert.equal(invite2.role, 'maintain');
    assert.equal(invite2.invite_token, data2.inviteToken);
  });
});

test('invite for someone else returns 403', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    await setTestSession('owner-1', 'owner@example.com', 'owner');

    const res = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'invitee@example.com',
      role: 'write',
      expiresInHours: 24
    }));
    const data = await res.json();
    const inviteToken = data.inviteToken;

    await setTestSession('other-1', 'other@example.com', 'other');
    const acceptRes = await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteToken,
      action: 'accept'
    }));
    assert.equal(acceptRes.status, 403);
    const errorData = await acceptRes.json();
    assert.equal(errorData.error, 'This invite is not for you');
  });
});

test('email normalization works (case insensitive)', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    await setTestSession('owner-1', 'owner@example.com', 'owner');

    const res = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'INVITEE@EXAMPLE.COM',
      role: 'write',
      expiresInHours: 24
    }));
    const data = await res.json();

    const stored = sqlite.prepare('SELECT email FROM org_member_invites WHERE id = ?')
      .get(data.inviteId);
    assert.equal(stored.email, 'invitee@example.com');

    await setTestSession('invitee-1', 'invitee@example.com', 'invitee');
    const acceptRes = await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteToken: data.inviteToken,
      action: 'accept'
    }));
    assert.equal(acceptRes.status, 200);
  });
});

test('email normalization works (trim whitespace)', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    await setTestSession('owner-1', 'owner@example.com', 'owner');

    const res = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: '  invitee@example.com  ',
      role: 'write',
      expiresInHours: 24
    }));
    const data = await res.json();

    const stored = sqlite.prepare('SELECT email FROM org_member_invites WHERE id = ?')
      .get(data.inviteId);
    assert.equal(stored.email, 'invitee@example.com');
  });
});

test('re-invite with different role updates role', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    await setTestSession('owner-1', 'owner@example.com', 'owner');

    const res = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'invitee@example.com',
      role: 'write',
      expiresInHours: 24
    }));
    const data = await res.json();
    const inviteToken = data.inviteToken;

    await setTestSession('invitee-1', 'invitee@example.com', 'invitee');
    await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteToken,
      action: 'decline'
    }));

    await setTestSession('owner-1', 'owner@example.com', 'owner');
    const res2 = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'invitee@example.com',
      role: 'admin',
      expiresInHours: 24
    }));
    const data2 = await res2.json();

    assert.equal(data2.inviteId, data.inviteId);
    // Verify role from DB since response may not include role field
    const invite2 = sqlite.prepare('SELECT * FROM org_member_invites WHERE id = ?')
      .get(data.inviteId);
    assert.equal(invite2.role, 'admin');
  });
});

test('expired invite returns 410', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const inviteId = 'expired-invite';
    sqlite.prepare(`
      INSERT INTO org_member_invites (id, org_id, email, role, invited_by, invite_token, expires_at, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(inviteId, 'org-1', 'invitee@example.com', 'write', 'owner-1', 'expired-token', past, past, past);

    await setTestSession('invitee-1', 'invitee@example.com', 'invitee');
    const res = await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteToken: 'expired-token',
      action: 'accept'
    }));
    assert.equal(res.status, 410);
    const data = await res.json();
    assert.equal(data.error, 'Invite has expired');
  });
});

test('already resolved invite returns 409', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    await setTestSession('owner-1', 'owner@example.com', 'owner');

    const res = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'invitee@example.com',
      role: 'write',
      expiresInHours: 24
    }));
    const data = await res.json();
    const inviteToken = data.inviteToken;

    await setTestSession('invitee-1', 'invitee@example.com', 'invitee');
    await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteToken,
      action: 'accept'
    }));

    await setTestSession('invitee-1', 'invitee@example.com', 'invitee');
    const res2 = await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteToken,
      action: 'accept'
    }));
    assert.equal(res2.status, 409);
    const data2 = await res2.json();
    assert.match(data2.error, /Invite already accepted/);
  });
});

test('email lookup uses LOWER(email) for case insensitive matching', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    await setTestSession('owner-1', 'owner@example.com', 'owner');

    const res = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'ANA@X.COM',
      role: 'write',
      expiresInHours: 24
    }));
    const data = await res.json();

    await setTestSession('ana-1', 'Ana@x.com', 'ana');
    const acceptRes = await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteToken: data.inviteToken,
      action: 'accept'
    }));
    assert.equal(acceptRes.status, 200);
    const acceptData = await acceptRes.json();
    assert.equal(acceptData.ok, true);
  });
});

test('declining via inviteId fallback marks member invite declined and does not join org', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    await setTestSession('owner-1', 'owner@example.com', 'owner');

    const res = await POST(makeRequest('POST', '/api/orgs/invite', {
      orgId: 'org-1',
      email: 'invitee@example.com',
      role: 'write',
      expiresInHours: 24
    }));
    const data = await res.json();

    await setTestSession('invitee-1', 'invitee@example.com', 'invitee');
    const declineRes = await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteId: data.inviteToken,
      action: 'decline'
    }));
    assert.equal(declineRes.status, 200);
    const declineData = await declineRes.json();
    assert.equal(declineData.declined, true);

    const row = sqlite.prepare('SELECT status FROM org_member_invites WHERE id = ?').get(data.inviteId);
    assert.equal(row.status, 'declined');
    const member = sqlite.prepare('SELECT * FROM org_members WHERE org_id = ? AND user_id = ?').get('org-1', 'invitee-1');
    assert.equal(member, undefined);
  });
});

test('declining a general shareable invite returns 400 and does not add member', async () => {
  const sqlite = setup();
  await withContext(sqlite, async () => {
    const now = Math.floor(Date.now() / 1000);
    sqlite.prepare(`
      INSERT INTO org_invites (id, org_id, role, created_by, max_uses, uses, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
    `).run('share-invite-1', 'org-1', 'write', 'owner-1', 5, now);

    await setTestSession('invitee-1', 'invitee@example.com', 'invitee');
    const res = await PUT(makeRequest('PUT', '/api/orgs/invite', {
      inviteId: 'share-invite-1',
      action: 'decline'
    }));
    assert.equal(res.status, 400);

    const member = sqlite.prepare('SELECT * FROM org_members WHERE org_id = ? AND user_id = ?').get('org-1', 'invitee-1');
    assert.equal(member, undefined);
    const share = sqlite.prepare('SELECT uses FROM org_invites WHERE id = ?').get('share-invite-1');
    assert.equal(share.uses, 0);
  });
});
