export const runtime = 'edge';
import { NextResponse } from 'next/server';
import { getSession } from '../../../../lib/auth';
import { sendOrgInvite } from '../../../../lib/email.js';

// Create invite link (general shareable link) OR member invite (tracked)
export async function POST(request) {
  const session = await getSession();
  if (!session?.userId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  const { orgId, role, maxUses, expiresInHours, email, username } = await request.json();
  if (!orgId || !['admin', 'maintain', 'write', 'read'].includes(role)) {
    return NextResponse.json({ error: 'Invalid parameters' }, { status: 400 });
  }

  try {
    const { getDB } = await import('../../../../lib/cloudflare');
    const db = getDB();

    // Must be owner or admin
    const org = await db.prepare('SELECT owner_id FROM orgs WHERE id = ?').bind(orgId).first();
    if (!org) return NextResponse.json({ error: 'Org not found' }, { status: 404 });

    const isOwner = org.owner_id === session.userId;
    const myRole = await db.prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?').bind(orgId, session.userId).first();
    if (!isOwner && myRole?.role !== 'admin' && myRole?.role !== 'maintain') {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
    }

    // A maintainer can invite writers, but cannot hand out the admin role they
    // do not hold themselves.
    if (role === 'admin' && !isOwner && myRole?.role !== 'admin') {
      return NextResponse.json({ error: 'Only an owner or admin can create an admin invite' }, { status: 403 });
    }

    // If email or username provided, create individual member invite
    if (email || username) {
      let targetUser = null;
      let targetEmail = email ? email.toLowerCase().trim() : null;

      if (username) {
        // Strip @ prefix if user enters @username
        const cleanUsername = username.replace(/^@/, '').trim();
        targetUser = await db.prepare('SELECT id, email, username, display_name FROM users WHERE username = ?').bind(cleanUsername).first();
        if (!targetUser) return NextResponse.json({ error: 'User not found' }, { status: 404 });
        targetEmail = targetUser.email.toLowerCase().trim();
      } else if (email) {
        targetUser = await db.prepare('SELECT id, email, username, display_name FROM users WHERE LOWER(email) = ?').bind(targetEmail).first();
      }

      // Check if already a member
      if (targetUser) {
        const existing = await db.prepare('SELECT user_id FROM org_members WHERE org_id = ? AND user_id = ?')
          .bind(orgId, targetUser.id).first();
        if (existing) {
          return NextResponse.json({ error: 'User is already a member' }, { status: 409 });
        }
      }

      // Check for existing invite (any status) — reset to pending if found
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = expiresInHours ? now + (expiresInHours * 3600) : null;
      const inviteToken = crypto.randomUUID().replace(/-/g, '');

      const existingInvite = await db.prepare('SELECT * FROM org_member_invites WHERE org_id = ? AND LOWER(email) = ?')
        .bind(orgId, targetEmail).first();

      let inviteId;
      if (existingInvite) {
        // Reset existing invite to pending with new token/expiry
        inviteId = existingInvite.id;
        await db.prepare(`
          UPDATE org_member_invites
          SET status = 'pending', role = ?, invite_token = ?, expires_at = ?, updated_at = ?
          WHERE id = ?
        `).bind(role, inviteToken, expiresAt, now, inviteId).run();
      } else {
        // Create new invite
        inviteId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
        await db.prepare(`
          INSERT INTO org_member_invites (id, org_id, email, user_id, role, invited_by, invite_token, expires_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(inviteId, orgId, targetEmail, targetUser?.id || null, role, session.userId, inviteToken, expiresAt, now, now).run();
      }

      // Send email if user exists or email provided
      const inviter = await db.prepare('SELECT display_name, username, avatar_url FROM users WHERE id = ?').bind(session.userId).first();
      const orgInfo = await db.prepare('SELECT name, slug, logo_url FROM orgs WHERE id = ?').bind(orgId).first();

      let emailSent = true;
      if (targetEmail) {
        // Include inviteToken as query param so the join page recognizes it as a member invite
        const inviteUrl = `${new URL(request.url).origin}/org/join/${inviteToken}?inviteToken=${inviteToken}`;
        const declineUrl = `${new URL(request.url).origin}/org/join/${inviteToken}?inviteToken=${inviteToken}&decline=1`;
        try {
          await sendOrgInvite(targetEmail, {
            orgName: orgInfo.name,
            orgSlug: orgInfo.slug,
            orgLogoUrl: orgInfo.logo_url,
            inviterName: inviter?.display_name || inviter?.username,
            inviterAvatar: inviter?.avatar_url,
            recipientName: targetUser?.display_name || targetUser?.username || targetEmail,
            recipientAvatar: targetUser?.avatar_url,
            role,
            inviteUrl,
            declineUrl,
          });
        } catch (e) {
          console.error('Invite email failed:', e);
          emailSent = false;
        }
      }

      return NextResponse.json({ ok: true, inviteId, inviteToken, url: `/org/join/${inviteToken}?inviteToken=${inviteToken}`, email: targetEmail, emailSent });
    }

    // Otherwise create general shareable invite link
    const inviteId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = expiresInHours ? now + (expiresInHours * 3600) : null;

    await db.prepare(`
      INSERT INTO org_invites (id, org_id, role, created_by, max_uses, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(inviteId, orgId, role, session.userId, maxUses || null, expiresAt, now).run();

    return NextResponse.json({ ok: true, inviteId, url: `/org/join/${inviteId}` });
  } catch (e) {
    console.error('Create invite error:', e);
    return NextResponse.json({ error: 'Failed to create invite' }, { status: 500 });
  }
}

// Accept or decline member invite (inviteToken) or general invite (inviteId)
// Or update member invite role (by org owner/admin)
export async function PUT(request) {
  const session = await getSession();
  if (!session?.userId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  const { inviteToken, inviteId, action, role, orgId, type } = await request.json();

  // Handle role update for member invite (by org owner/admin)
  if (inviteId && role && type === 'member') {
    try {
      const { getDB } = await import('../../../../lib/cloudflare');
      const db = getDB();

      // Verify user can manage this org
      const org = await db.prepare('SELECT owner_id FROM orgs WHERE id = ?').bind(orgId).first();
      if (!org) return NextResponse.json({ error: 'Org not found' }, { status: 404 });

      const isOwner = org.owner_id === session.userId;
      const membership = await db.prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?').bind(orgId, session.userId).first();
      const isAdmin = membership?.role === 'admin';

      if (!isOwner && !isAdmin) {
        return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
      }

      if (!['admin', 'maintain', 'write', 'read'].includes(role)) {
        return NextResponse.json({ error: 'Invalid role' }, { status: 400 });
      }

      // Cannot assign admin role unless owner/admin
      if (role === 'admin' && !isOwner) {
        return NextResponse.json({ error: 'Only owner can assign admin role' }, { status: 403 });
      }

      const now = Math.floor(Date.now() / 1000);
      await db.prepare('UPDATE org_member_invites SET role = ?, updated_at = ? WHERE id = ? AND org_id = ?')
        .bind(role, now, inviteId, orgId).run();

      return NextResponse.json({ ok: true });
    } catch (e) {
      console.error('Update invite role error:', e);
      return NextResponse.json({ error: 'Failed to update role' }, { status: 500 });
    }
  }

  // Handle accept/decline for member invite (by token) or general invite (by id)
  if (!inviteToken && !inviteId) {
    return NextResponse.json({ error: 'Missing inviteToken or inviteId' }, { status: 400 });
  }
  const resolvedAction = action || (inviteId && !inviteToken ? 'accept' : action);
  if (!['accept', 'decline'].includes(resolvedAction)) {
    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  }

  try {
    const { getDB } = await import('../../../../lib/cloudflare');
    const db = getDB();
    const now = Math.floor(Date.now() / 1000);

    // Handle member invite (by token)
    if (inviteToken) {
      const invite = await db.prepare('SELECT * FROM org_member_invites WHERE invite_token = ?').bind(inviteToken).first();
      if (!invite) return NextResponse.json({ error: 'Invite not found' }, { status: 404 });

      // Check expiry
      if (invite.expires_at && invite.expires_at < now) {
        return NextResponse.json({ error: 'Invite has expired' }, { status: 410 });
      }

      // Check if already resolved
      if (invite.status !== 'pending') {
        return NextResponse.json({ error: `Invite already ${invite.status}` }, { status: 409 });
      }

      // Verify the invite is for this user (by email or user_id)
      const user = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(session.userId).first();
      if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });

      // Null-safe, case-insensitive email comparison
      const emailMatch = (invite.email || '').toLowerCase() === (user.email || '').toLowerCase();
      const userIdMatch = invite.user_id && invite.user_id === user.id;

      if (!emailMatch && !userIdMatch) {
        return NextResponse.json({ error: 'This invite is not for you' }, { status: 403 });
      }

      if (resolvedAction === 'accept') {
        // Check if already a member
        const existing = await db.prepare('SELECT user_id FROM org_members WHERE org_id = ? AND user_id = ?')
          .bind(invite.org_id, user.id).first();
        if (existing) {
          // Update invite status to accepted
          await db.prepare('UPDATE org_member_invites SET status = ?, updated_at = ? WHERE id = ?')
            .bind('accepted', now, invite.id).run();
          const org = await db.prepare('SELECT slug, name FROM orgs WHERE id = ?').bind(invite.org_id).first();
          return NextResponse.json({ ok: true, orgSlug: org?.slug, orgName: org?.name, alreadyMember: true });
        }

        // Add as member
        await db.prepare('INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
          .bind(invite.org_id, user.id, invite.role, now).run();

        // Update invite status
        await db.prepare('UPDATE org_member_invites SET status = ?, updated_at = ? WHERE id = ?')
          .bind('accepted', now, invite.id).run();

        // Get org info for redirect
        const org = await db.prepare('SELECT slug, name FROM orgs WHERE id = ?').bind(invite.org_id).first();

        return NextResponse.json({ ok: true, orgSlug: org?.slug, orgName: org?.name });
      } else {
        // Decline
        await db.prepare('UPDATE org_member_invites SET status = ?, updated_at = ? WHERE id = ?')
          .bind('declined', now, invite.id).run();

        return NextResponse.json({ ok: true, declined: true });
      }
    }

    // Handle general invite (by id) - legacy, with fallback to member invites
    if (inviteId) {
      let invite = await db.prepare('SELECT * FROM org_invites WHERE id = ?').bind(inviteId).first();

      // Fallback: check member invites by invite_token
      if (!invite) {
        invite = await db.prepare('SELECT * FROM org_member_invites WHERE invite_token = ?').bind(inviteId).first();
        if (!invite) return NextResponse.json({ error: 'Invite not found' }, { status: 404 });
      }

      const isMemberInvite = !!invite.invite_token;

      // Check expiry
      if (invite.expires_at && invite.expires_at < now) {
        return NextResponse.json({ error: 'Invite has expired' }, { status: 410 });
      }

      // For general invites, check max uses
      if (!isMemberInvite && invite.max_uses && invite.uses >= invite.max_uses) {
        return NextResponse.json({ error: 'Invite has reached max uses' }, { status: 410 });
      }

      // For member invites, check if already resolved
      if (isMemberInvite && invite.status !== 'pending') {
        return NextResponse.json({ error: `Invite already ${invite.status}` }, { status: 409 });
      }

      // Verify the invite is for this user (member invites only)
      let user;
      if (isMemberInvite) {
        user = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(session.userId).first();
        if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });

        const emailMatch = (invite.email || '').toLowerCase() === (user.email || '').toLowerCase();
        const userIdMatch = invite.user_id && invite.user_id === user.id;

        if (!emailMatch && !userIdMatch) {
          return NextResponse.json({ error: 'This invite is not for you' }, { status: 403 });
        }
      }

      if (resolvedAction === 'decline') {
        if (!isMemberInvite) {
          return NextResponse.json({ error: 'Shareable invites cannot be declined' }, { status: 400 });
        }
        await db.prepare('UPDATE org_member_invites SET status = ?, updated_at = ? WHERE id = ?')
          .bind('declined', now, invite.id).run();
        return NextResponse.json({ ok: true, declined: true });
      }

      // Check if already a member
      const targetUserId = isMemberInvite ? user.id : session.userId;
      const existing = await db.prepare('SELECT user_id FROM org_members WHERE org_id = ? AND user_id = ?')
        .bind(invite.org_id, targetUserId).first();
      if (existing) {
        if (isMemberInvite) {
          // Update invite status to accepted
          await db.prepare('UPDATE org_member_invites SET status = ?, updated_at = ? WHERE id = ?')
            .bind('accepted', now, invite.id).run();
          const org = await db.prepare('SELECT slug, name FROM orgs WHERE id = ?').bind(invite.org_id).first();
          return NextResponse.json({ ok: true, orgSlug: org?.slug, orgName: org?.name, alreadyMember: true });
        }
        return NextResponse.json({ error: 'Already a member' }, { status: 409 });
      }

      // Add as member (accept for member invites, or join for general invites)
      await db.prepare('INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
        .bind(invite.org_id, targetUserId, invite.role, now).run();

      if (isMemberInvite) {
        // Update invite status
        await db.prepare('UPDATE org_member_invites SET status = ?, updated_at = ? WHERE id = ?')
          .bind('accepted', now, invite.id).run();
      } else {
        // Increment uses for general invite
        await db.prepare('UPDATE org_invites SET uses = uses + 1 WHERE id = ?').bind(inviteId).run();
      }

      // Get org info for redirect
      const org = await db.prepare('SELECT slug, name FROM orgs WHERE id = ?').bind(invite.org_id).first();

      return NextResponse.json({ ok: true, orgSlug: org?.slug, orgName: org?.name });
    }
  } catch (e) {
    console.error('Resolve invite error:', e);
    return NextResponse.json({ error: 'Failed to resolve invite' }, { status: 500 });
  }
}

// GET — single-invite preview (?inviteToken, auth-optional for OG + join page) OR
// the org's invite list (?orgId, requires auth) OR member invites list (?orgId&type=member)
export async function GET(request) {
  const session = await getSession();
  const { searchParams } = new URL(request.url);
  const inviteToken = searchParams.get('inviteToken');
  const inviteId = searchParams.get('inviteId'); // legacy general invite

  // Member invite preview (by token)
  if (inviteToken) {
    try {
      const { getDB } = await import('../../../../lib/cloudflare');
      const db = getDB();
      const invite = await db.prepare('SELECT * FROM org_member_invites WHERE invite_token = ?').bind(inviteToken).first();
      if (!invite) return NextResponse.json({ error: 'Invite not found' }, { status: 404 });

      const now = Math.floor(Date.now() / 1000);
      const expired = !!(invite.expires_at && invite.expires_at < now);
      const org = await db.prepare('SELECT slug, name, tagline, description, logo_url, logo_r2_key, owner_id FROM orgs WHERE id = ?')
        .bind(invite.org_id).first();
      const owner = org ? await db.prepare('SELECT display_name, username FROM users WHERE id = ?').bind(org.owner_id).first() : null;
      const inviter = await db.prepare('SELECT display_name, username, avatar_url FROM users WHERE id = ?').bind(invite.invited_by).first();
      let alreadyMember = false;
      if (session?.userId) {
        const m = await db.prepare('SELECT user_id FROM org_members WHERE org_id = ? AND user_id = ?')
          .bind(invite.org_id, session.userId).first();
        alreadyMember = !!m;
      }
      return NextResponse.json({
        invite: { role: invite.role, status: invite.status, expired, valid: !expired && invite.status === 'pending' },
        org: org ? { slug: org.slug, name: org.name, tagline: org.tagline || '', description: org.description, logo_url: org.logo_url || null } : null,
        owner: owner ? { display_name: owner.display_name, username: owner.username } : null,
        inviter: inviter ? { display_name: inviter.display_name, username: inviter.username, avatar_url: inviter.avatar_url } : null,
        alreadyMember,
        authed: !!session?.userId,
        email: invite.email,
      });
    } catch {
      return NextResponse.json({ error: 'Failed to load invite' }, { status: 500 });
    }
  }

  // Legacy general invite preview — also handles member invite tokens passed as inviteId
  if (inviteId) {
    try {
      const { getDB } = await import('../../../../lib/cloudflare');
      const db = getDB();
      const now = Math.floor(Date.now() / 1000);

      // First try general invite (org_invites)
      let invite = await db.prepare('SELECT * FROM org_invites WHERE id = ?').bind(inviteId).first();

      // Fallback: check member invites (org_member_invites) by invite_token
      if (!invite) {
        invite = await db.prepare('SELECT * FROM org_member_invites WHERE invite_token = ?').bind(inviteId).first();
        if (!invite) return NextResponse.json({ error: 'Invite not found' }, { status: 404 });
      }

      const expired = !!invite.expires_at && invite.expires_at < now;
      const maxed = invite.max_uses && invite.uses >= invite.max_uses;
      const org = await db.prepare('SELECT slug, name, tagline, description, logo_url, logo_r2_key, owner_id FROM orgs WHERE id = ?')
        .bind(invite.org_id).first();
      const owner = org ? await db.prepare('SELECT display_name, username FROM users WHERE id = ?').bind(org.owner_id).first() : null;
      let alreadyMember = false;
      if (session?.userId) {
        const m = await db.prepare('SELECT user_id FROM org_members WHERE org_id = ? AND user_id = ?')
          .bind(invite.org_id, session.userId).first();
        alreadyMember = !!m;
      }

      if (invite.invite_token) {
        // Member invite response format
        const inviter = await db.prepare('SELECT display_name, username, avatar_url FROM users WHERE id = ?').bind(invite.invited_by).first();
        return NextResponse.json({
          invite: { role: invite.role, status: invite.status, expired, valid: !expired && invite.status === 'pending' },
          org: org ? { slug: org.slug, name: org.name, tagline: org.tagline || '', description: org.description, logo_url: org.logo_url || null } : null,
          owner: owner ? { display_name: owner.display_name, username: owner.username } : null,
          inviter: inviter ? { display_name: inviter.display_name, username: inviter.username, avatar_url: inviter.avatar_url } : null,
          alreadyMember,
          authed: !!session?.userId,
          email: invite.email,
        });
      }

      // General invite response format
      return NextResponse.json({
        invite: { role: invite.role, expired, maxed, valid: !expired && !maxed },
        org: org ? { slug: org.slug, name: org.name, tagline: org.tagline || '', description: org.description, logo_url: org.logo_url || null } : null,
        owner: owner ? { display_name: owner.display_name, username: owner.username } : null,
        alreadyMember,
        authed: !!session?.userId,
      });
    } catch {
      return NextResponse.json({ error: 'Failed to load invite' }, { status: 500 });
    }
  }

  // List invites for org (requires auth)
  if (!session?.userId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  const orgId = searchParams.get('orgId');
  const type = searchParams.get('type'); // 'member' for individual invites, default for general
  if (!orgId) return NextResponse.json({ error: 'Missing orgId' }, { status: 400 });

  try {
    const { getDB } = await import('../../../../lib/cloudflare');
    const db = getDB();

    const org = await db.prepare('SELECT owner_id FROM orgs WHERE id = ?').bind(orgId).first();
    if (!org) return NextResponse.json({ error: 'Org not found' }, { status: 404 });

    const membership = await db.prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?')
      .bind(orgId, session.userId).first();
    // Invite ids are bearer credentials. Only people who can already manage
    // membership may enumerate them for an org.
    const canManageInvites = org.owner_id === session.userId
      || membership?.role === 'admin'
      || membership?.role === 'maintain';
    if (!canManageInvites) {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
    }

    if (type === 'member') {
      // List individual member invites with status
      const invites = await db.prepare(`
        SELECT i.*, u.username as invited_by_name, u.display_name as invited_by_display_name, u.avatar_url as invited_by_avatar
        FROM org_member_invites i
        JOIN users u ON u.id = i.invited_by
        WHERE i.org_id = ?
        ORDER BY i.created_at DESC
      `).bind(orgId).all();

      // For each invite, check if user exists and get their info
      const results = await Promise.all((invites?.results || []).map(async (inv) => {
        let userInfo = null;
        if (inv.user_id) {
          userInfo = await db.prepare('SELECT id, username, display_name, avatar_url FROM users WHERE id = ?').bind(inv.user_id).first();
        }
        return {
          ...inv,
          user: userInfo,
        };
      }));

      return NextResponse.json({ invites: results });
    }

    // Default: list general shareable invites
    const invites = await db.prepare(`
      SELECT i.*, u.username as created_by_name
      FROM org_invites i
      JOIN users u ON u.id = i.created_by
      WHERE i.org_id = ?
      ORDER BY i.created_at DESC
    `).bind(orgId).all();

    return NextResponse.json({ invites: invites?.results || [] });
  } catch (e) {
    console.error('List invites error:', e);
    return NextResponse.json({ error: 'Invites could not be listed.' }, { status: 503 });
  }
}

// Delete invite (general or member)
export async function DELETE(request) {
  const session = await getSession();
  if (!session?.userId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  const { inviteId, orgId, type } = await request.json(); // type: 'member' | 'general'
  if (!inviteId || !orgId) return NextResponse.json({ error: 'Missing params' }, { status: 400 });

  try {
    const { getDB } = await import('../../../../lib/cloudflare');
    const db = getDB();

    const org = await db.prepare('SELECT owner_id FROM orgs WHERE id = ?').bind(orgId).first();
    const isOwner = org?.owner_id === session.userId;
    const myRole = await db.prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?').bind(orgId, session.userId).first();

    if (!isOwner && myRole?.role !== 'admin') {
      if (myRole?.role !== 'maintain') {
        return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
      }
      // Maintainers can only revoke non-admin invites
      if (type === 'member') {
        const invite = await db.prepare('SELECT role FROM org_member_invites WHERE id = ? AND org_id = ?')
          .bind(inviteId, orgId).first();
        if (invite?.role === 'admin') {
          return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
        }
      } else {
        const invite = await db.prepare('SELECT role FROM org_invites WHERE id = ? AND org_id = ?')
          .bind(inviteId, orgId).first();
        if (invite?.role === 'admin') {
          return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
        }
      }
    }

    if (type === 'member') {
      await db.prepare('DELETE FROM org_member_invites WHERE id = ? AND org_id = ?').bind(inviteId, orgId).run();
    } else {
      await db.prepare('DELETE FROM org_invites WHERE id = ? AND org_id = ?').bind(inviteId, orgId).run();
    }
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: 'Failed to delete' }, { status: 500 });
  }
}