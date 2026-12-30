import { decompressBlogContent } from './compress';
import { countBlockWords } from './wordCount';

export const MIN_EXPIRY_HOURS = 1;
export const MAX_EXPIRY_HOURS = 720;
export const DEFAULT_EXPIRY_HOURS = 72;
export const MAX_ACTIVE_LINKS_PER_BLOG = 25;
export const PREVIEW_RETENTION_SECONDS = 30 * 24 * 60 * 60;
export const PREVIEW_UNAVAILABLE_MESSAGE = 'Preview link is invalid, expired, or revoked';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function hashPreviewToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function generatePreviewToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = bytesToBase64Url(bytes);
  const tokenHash = await hashPreviewToken(token);
  return { token, tokenHash, tokenPrefix: token.slice(0, 10) };
}

export function parseExpiresInHours(value) {
  if (value === undefined) return { ok: true, hours: DEFAULT_EXPIRY_HOURS };
  if (typeof value !== 'number' || !Number.isInteger(value)) return { ok: false };
  if (value < MIN_EXPIRY_HOURS || value > MAX_EXPIRY_HOURS) return { ok: false };
  return { ok: true, hours: value };
}

export function presentPreviewLink(row, now = Math.floor(Date.now() / 1000)) {
  const expiresAt = Number(row.expires_at);
  const revokedAt = row.revoked_at == null ? null : Number(row.revoked_at);
  return {
    id: row.id,
    blogId: row.blog_id,
    tokenPrefix: row.token_prefix,
    status: revokedAt !== null ? 'revoked' : expiresAt <= now ? 'expired' : 'active',
    expiresAt,
    revokedAt,
    viewCount: Number(row.view_count || 0),
    lastViewedAt: row.last_viewed_at == null ? null : Number(row.last_viewed_at),
    createdAt: Number(row.created_at),
    createdBy: row.created_by || null,
  };
}

export async function createPreviewLink(db, { blogId, userId, expiresInHours, now = Math.floor(Date.now() / 1000) }) {
  const parsed = parseExpiresInHours(expiresInHours);
  if (!parsed.ok) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_expiry',
      error: `expiresInHours must be an integer between ${MIN_EXPIRY_HOURS} and ${MAX_EXPIRY_HOURS}`,
    };
  }

  const active = await db.prepare(`
    SELECT COUNT(*) AS c FROM blog_preview_links
    WHERE blog_id = ? AND revoked_at IS NULL AND expires_at > ?
  `).bind(blogId, now).first();

  if (Number(active?.c || 0) >= MAX_ACTIVE_LINKS_PER_BLOG) {
    return {
      ok: false,
      status: 409,
      code: 'preview_link_limit_reached',
      error: `This story already has ${MAX_ACTIVE_LINKS_PER_BLOG} active preview links. Revoke an existing link before creating another.`,
    };
  }

  const { token, tokenHash, tokenPrefix } = await generatePreviewToken();
  const id = crypto.randomUUID();
  const expiresAt = now + parsed.hours * 3600;

  await db.prepare(`
    INSERT INTO blog_preview_links
      (id, blog_id, created_by, token_hash, token_prefix, expires_at, view_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).bind(id, blogId, userId, tokenHash, tokenPrefix, expiresAt, now).run();

  return {
    ok: true,
    link: presentPreviewLink({
      id,
      blog_id: blogId,
      created_by: userId,
      token_prefix: tokenPrefix,
      expires_at: expiresAt,
      revoked_at: null,
      view_count: 0,
      last_viewed_at: null,
      created_at: now,
    }, now),
    token,
    path: `/preview/${token}`,
  };
}

export async function listPreviewLinks(db, { blogId, now = Math.floor(Date.now() / 1000) }) {
  const res = await db.prepare(`
    SELECT id, blog_id, created_by, token_prefix, expires_at, revoked_at, view_count, last_viewed_at, created_at
    FROM blog_preview_links
    WHERE blog_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT 100
  `).bind(blogId).all();

  return (res?.results || []).map((row) => presentPreviewLink(row, now));
}

export async function revokePreviewLink(db, { blogId, linkId, now = Math.floor(Date.now() / 1000) }) {
  const row = await db.prepare(
    'SELECT id, revoked_at FROM blog_preview_links WHERE id = ? AND blog_id = ? LIMIT 1',
  ).bind(linkId, blogId).first();

  if (!row) {
    return { ok: false, status: 404, code: 'preview_link_not_found', error: 'Preview link not found' };
  }
  if (row.revoked_at != null) {
    return { ok: true, id: row.id, revokedAt: Number(row.revoked_at), alreadyRevoked: true };
  }

  await db.prepare(
    'UPDATE blog_preview_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
  ).bind(now, row.id).run();

  return { ok: true, id: row.id, revokedAt: now, alreadyRevoked: false };
}

function previewNotFound() {
  return { ok: false, status: 404, error: PREVIEW_UNAVAILABLE_MESSAGE };
}

export async function resolvePreviewToken(db, token, { now = Math.floor(Date.now() / 1000), recordView = true } = {}) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return previewNotFound();

  const tokenHash = await hashPreviewToken(token);
  const row = await db.prepare(`
    SELECT l.id AS link_id, l.expires_at AS link_expires_at, l.revoked_at AS link_revoked_at,
           b.id, b.slug, b.slugid, b.title, b.subtitle, b.page_emoji, b.content, b.excerpt,
           b.cover_image_r2_key, b.cover_pos_x, b.cover_pos_y, b.cover_zoom,
           b.status, b.secret, b.member_only, b.deleted_at, b.published_as,
           b.read_time_minutes, b.published_at, b.created_at, b.updated_at,
           u.username AS author_username, u.display_name AS author_name,
           u.designation AS author_designation, u.avatar_url AS author_avatar
    FROM blog_preview_links l
    JOIN blogs b ON b.id = l.blog_id
    JOIN users u ON u.id = b.author_id
    WHERE l.token_hash = ?
    LIMIT 1
  `).bind(tokenHash).first();

  if (!row || (row.deleted_at !== null && row.deleted_at !== undefined) || row.link_revoked_at != null || Number(row.link_expires_at) <= now) {
    return previewNotFound();
  }

  let blocks = [];
  try {
    const parsed = decompressBlogContent(row.content);
    if (Array.isArray(parsed)) blocks = parsed;
  } catch {}

  const tagRes = await db.prepare('SELECT tag FROM blog_tags WHERE blog_id = ? ORDER BY tag ASC').bind(row.id).all();
  const tags = (tagRes?.results || []).map((t) => t.tag);

  let coAuthors = [];
  if (!row.secret) {
    const coAuthorRes = await db.prepare(`
      SELECT u.username, u.display_name, u.designation, u.avatar_url, bc.role
      FROM blog_co_authors bc JOIN users u ON u.id = bc.user_id
      WHERE bc.blog_id = ? AND bc.status = 'accepted'
      ORDER BY bc.added_at LIMIT 10
    `).bind(row.id).all();
    coAuthors = coAuthorRes?.results || [];
  }

  let org = null;
  if (typeof row.published_as === 'string' && row.published_as.startsWith('org:')) {
    const orgRow = await db.prepare(
      'SELECT name, slug, logo_url, logo_r2_key FROM orgs WHERE id = ? LIMIT 1',
    ).bind(row.published_as.slice(4)).first();
    if (orgRow) {
      org = {
        name: orgRow.name,
        slug: orgRow.slug,
        logo_url: orgRow.logo_url || orgRow.logo_r2_key || null,
      };
    }
  }

  if (recordView) {
    await db.prepare(`
      UPDATE blog_preview_links
      SET view_count = view_count + 1, last_viewed_at = ?
      WHERE id = ? AND revoked_at IS NULL AND expires_at > ?
    `).bind(now, row.link_id, now).run();
  }

  const authorFields = row.secret
    ? { author_username: null, author_name: null, author_designation: null, author_avatar: null }
    : {
        author_username: row.author_username || null,
        author_name: row.author_name || null,
        author_designation: row.author_designation || null,
        author_avatar: row.author_avatar || null,
      };

  return {
    ok: true,
    blog: {
      id: row.id,
      slug: row.slug,
      slugid: row.slugid || row.id,
      title: row.title || 'Untitled draft',
      subtitle: row.subtitle || '',
      excerpt: row.excerpt || '',
      page_emoji: row.page_emoji || null,
      blocks,
      tags,
      cover_image_r2_key: row.cover_image_r2_key || null,
      cover_pos_x: row.cover_pos_x ?? 50,
      cover_pos_y: row.cover_pos_y ?? 50,
      cover_zoom: row.cover_zoom ?? 1,
      status: row.status,
      secret: Number(row.secret || 0),
      member_only: Number(row.member_only || 0),
      published_as: row.published_as || 'personal',
      read_time_minutes: Number(row.read_time_minutes || 0),
      published_at: row.published_at || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      word_count: countBlockWords(blocks),
      co_authors: coAuthors,
      co_author_count: coAuthors.length,
      org,
      ...authorFields,
    },
    preview: {
      expiresAt: Number(row.link_expires_at),
    },
  };
}

export async function cleanupExpiredPreviewLinks(db, { now = Math.floor(Date.now() / 1000), retentionSeconds = PREVIEW_RETENTION_SECONDS } = {}) {
  const cutoff = now - retentionSeconds;
  const res = await db.prepare(`
    DELETE FROM blog_preview_links
    WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)
  `).bind(cutoff, cutoff).run();
  return Number(res?.meta?.changes || 0);
}
