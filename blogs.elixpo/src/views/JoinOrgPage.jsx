'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '../context/AuthContext';
import AppShell from '../components/AppShell';
import { generatePixelAvatar } from '../utils/pixelAvatar';

const ROLE_LABELS = { admin: 'Admin', maintain: 'Maintain', write: 'Write', read: 'Read' };

export default function JoinOrgPage({ inviteId, inviteToken: propInviteToken }) {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const inviteToken = propInviteToken || searchParams.get('inviteToken');
  const declineParam = searchParams.get('decline');
  const [phase, setPhase] = useState('loading'); // loading | preview | joining | declining | error | declined
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  // Send the user to the org page with a one-shot toast flag.
  const goToOrg = useCallback((slug, kind) => {
    router.replace(`/${slug}?joined=${kind}`);
  }, [router]);

  useEffect(() => {
    if (authLoading) return;
    // Must be signed in first — bounce through sign-in and come back here.
    if (!user) {
      const token = inviteToken || inviteId;
      // Preserve inviteToken query param for member invites
      const nextPath = inviteToken ? `/org/join/${token}?inviteToken=${inviteToken}` : `/org/join/${token}`;
      window.location.href = `/sign-in?next=${encodeURIComponent(nextPath)}`;
      return;
    }
    let active = true;
    (async () => {
      try {
        const token = inviteToken || inviteId;
        const param = inviteToken ? `inviteToken=${encodeURIComponent(inviteToken)}` : `inviteId=${encodeURIComponent(inviteId)}`;
        const res = await fetch(`/api/orgs/invite?${param}`);
        const d = await res.json().catch(() => ({}));
        if (!active) return;
        if (!res.ok || !d.org) { setError(d.error || 'This invite is no longer valid.'); setPhase('error'); return; }
        if (d.alreadyMember) { goToOrg(d.org.slug, 'member'); return; }
        
        // Handle member invite status
        if (d.invite?.status === 'accepted') {
          setPhase('declined'); // Use declined phase for accepted too, with different message
          setData({ ...d, inviteAccepted: true });
          return;
        }
        if (d.invite?.status === 'declined') {
          setPhase('declined');
          setData(d);
          return;
        }
        
        if (!d.invite?.valid) { 
          setError(d.invite?.expired ? 'This invite has expired.' : 'This invite is no longer valid.'); 
          setPhase('error'); 
          return; 
        }
        setData(d);
        setPhase('preview');
      } catch {
        if (active) { setError('Failed to load this invite.'); setPhase('error'); }
      }
    })();
    return () => { active = false; };
  }, [authLoading, user, inviteId, inviteToken, goToOrg]);

  const handleAction = async (action) => {
    if (!data?.org) return;
    setPhase(action === 'accept' ? 'joining' : 'declining');
    try {
      const token = inviteToken || inviteId;
      const body = inviteToken ? { inviteToken: token, action } : { inviteId: token, action };
      const res = await fetch('/api/orgs/invite', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok) {
        if (action === 'accept') {
          goToOrg(d.orgSlug || data.org.slug, '1');
        } else {
          setPhase('declined');
          setData({ ...data, invite: { ...data.invite, status: 'declined' } });
        }
        return;
      }
      if (res.status === 409) { 
        if (action === 'accept') {
          goToOrg(data.org.slug, 'member'); 
        }
        return; 
      }
      setError(d.error || `Failed to ${action}.`);
      setPhase('error');
    } catch {
      setError(`Failed to ${action}.`);
      setPhase('error');
    }
  };

  const org = data?.org;
  const ownerName = data?.owner?.display_name || data?.owner?.username || '';
  const inviterName = data?.inviter?.display_name || data?.inviter?.username || '';
  const avatar = org?.logo_url || (org ? generatePixelAvatar(org.slug) : '');
  const isMemberInvite = Boolean(inviteToken || data?.invite?.status);
  const inviteStatus = data?.invite?.status;

  return (
    <AppShell>
      <div className="min-h-[70vh] flex items-center justify-center px-6 py-16">
        <div className="w-full max-w-md text-center">
          {(phase === 'loading' || phase === 'joining' || phase === 'declining') && (
            <div className="flex flex-col items-center gap-4 py-10">
              <span className="h-8 w-8 rounded-full border-2 border-[var(--border-default)] border-t-[#9b7bf7] animate-spin" />
              <p className="text-[14px]" style={{ color: 'var(--text-muted)' }}>
                {phase === 'joining' ? 'Joining…' : phase === 'declining' ? 'Declining…' : 'Loading invite…'}
              </p>
            </div>
          )}

          {phase === 'error' && (
            <div className="flex flex-col items-center gap-4 py-10">
              <div className="h-12 w-12 rounded-full flex items-center justify-center" style={{ backgroundColor: 'rgba(248,113,113,0.12)' }}>
                <ion-icon name="alert-circle-outline" style={{ fontSize: '26px', color: '#f87171' }} />
              </div>
              <p className="text-[15px] font-medium" style={{ color: 'var(--text-primary)' }}>{error}</p>
              <Link href="/" className="text-[13px] font-medium" style={{ color: 'var(--accent)' }}>Go home</Link>
            </div>
          )}

          {phase === 'declined' && org && (
            <div className="rounded-2xl p-8" style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-default)' }}>
              <img src={avatar} alt="" className="h-20 w-20 rounded-2xl object-cover mx-auto mb-4" style={{ border: '1px solid var(--border-default)' }} />
              <div className="h-12 w-12 rounded-full flex items-center justify-center mx-auto mb-4" style={{ backgroundColor: data.inviteAccepted ? 'rgba(74,222,128,0.12)' : 'rgba(248,113,113,0.12)' }}>
                <ion-icon name={data.inviteAccepted ? 'checkmark-circle-outline' : 'close-circle-outline'} style={{ fontSize: '26px', color: data.inviteAccepted ? '#4ade80' : '#f87171' }} />
              </div>
              <p className="text-[12px] font-semibold uppercase tracking-wider mb-1" style={{ color: data.inviteAccepted ? '#4ade80' : '#f87171' }}>
                {data.inviteAccepted ? 'Invitation accepted' : 'Invitation declined'}
              </p>
              <h1 className="text-2xl font-bold mb-1" style={{ color: 'var(--text-primary)' }}>{org.name}</h1>
              {inviterName && <p className="text-[13px] mb-1" style={{ color: 'var(--text-muted)' }}>Invited by {inviterName}</p>}
              {(org.tagline || org.description) && <p className="text-[13px] mt-2 mb-1" style={{ color: 'var(--text-muted)' }}>{org.tagline || org.description}</p>}
              {data.inviteAccepted && (
                <p className="text-[12px] mt-3 mb-5" style={{ color: 'var(--text-faint)' }}>
                  Role: <span style={{ color: 'var(--text-secondary)' }}>{ROLE_LABELS[data.invite.role] || data.invite.role}</span>
                </p>
              )}
              <Link
                href={`/${org.slug}`}
                className="inline-flex px-4 py-2.5 rounded-xl text-[14px] font-medium transition-colors mt-4"
                style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
              >
                View organization
              </Link>
            </div>
          )}

          {phase === 'preview' && org && (
            <div className="rounded-2xl p-8" style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-default)' }}>
              <img src={avatar} alt="" className="h-20 w-20 rounded-2xl object-cover mx-auto mb-4" style={{ border: '1px solid var(--border-default)' }} />
              <p className="text-[12px] font-semibold uppercase tracking-wider mb-1" style={{ color: 'var(--accent)' }}>
                {isMemberInvite ? 'You\'ve been invited to join' : 'You\'re invited to join'}
              </p>
              <h1 className="text-2xl font-bold mb-1" style={{ color: 'var(--text-primary)' }}>{org.name}</h1>
              {inviterName ? (
                <p className="text-[13px] mb-1" style={{ color: 'var(--text-muted)' }}>Invited by {inviterName}</p>
              ) : ownerName ? (
                <p className="text-[13px] mb-1" style={{ color: 'var(--text-muted)' }}>by {ownerName}</p>
              ) : null}
              {(org.tagline || org.description) && <p className="text-[13px] mt-2 mb-1" style={{ color: 'var(--text-muted)' }}>{org.tagline || org.description}</p>}
              <p className="text-[12px] mt-3 mb-5" style={{ color: 'var(--text-faint)' }}>
                Role: <span style={{ color: 'var(--text-secondary)' }}>{ROLE_LABELS[data.invite.role] || data.invite.role}</span>
              </p>
              <div className="flex items-center gap-3">
                <button
                  onClick={() => handleAction('accept')}
                  className="flex-1 py-2.5 bg-[#9b7bf7] text-white font-semibold rounded-xl text-[14px] hover:bg-[#b69aff] transition-colors"
                >
                  {isMemberInvite ? 'Accept invitation' : `Join ${org.name}`}
                </button>
                {isMemberInvite ? (
                  <button
                    onClick={() => handleAction('decline')}
                    className="flex-1 px-4 py-2.5 rounded-xl text-[14px] font-medium transition-colors border border-[var(--border-default)]"
                    style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
                  >
                    Decline
                  </button>
                ) : (
                  <Link
                    href={`/${org.slug}`}
                    className="px-4 py-2.5 rounded-xl text-[14px] font-medium transition-colors"
                    style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
                  >
                    View first
                  </Link>
                )}
              </div>
              {isMemberInvite && (
                <Link
                  href={`/${org.slug}`}
                  className="inline-flex px-4 py-2.5 rounded-xl text-[14px] font-medium transition-colors mt-4 block text-center"
                  style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
                >
                  View organization first
                </Link>
              )}
            </div>
          )}
        </div>
      </div>
    </AppShell>
  );
}