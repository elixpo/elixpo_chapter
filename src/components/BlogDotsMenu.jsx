'use client';

import { useState, useEffect, useRef, useId } from 'react';
import { useAuth } from '../context/AuthContext';
import {
  followUser,
  followOrg,
  muteTarget,
  reportBlog,
  toggleCoAuthorVisibility,
  showLess,
  removeInterests,
  fetchFollowMenuState,
} from '../../lib/dotsMenuActions';

// Defined at module scope so rows keep their identity across renders and
// keyboard focus survives state updates while the menu is open.
// Decorative icon, hidden from assistive tech.
const Icon = ({ name, style }) => <span aria-hidden="true" className="inline-flex"><ion-icon name={name} style={style} /></span>;

const Row = ({ icon, label, onClick, danger, badge, disabled, kbd }) => (
  <button type="button" role="menuitem" tabIndex={-1} onClick={disabled ? undefined : onClick} aria-disabled={disabled || undefined}
    className="w-full text-left px-4 py-2 text-[14px] flex items-center gap-3 transition-colors"
    style={{ color: danger ? '#ef4444' : 'var(--text-body)', opacity: disabled ? 0.4 : 1, cursor: disabled ? 'default' : 'pointer' }}
    onMouseEnter={e => { if (!disabled) e.currentTarget.style.backgroundColor = 'var(--bg-hover)'; }}
    onMouseLeave={e => e.currentTarget.style.backgroundColor = 'transparent'}>
    {icon && <Icon name={icon} style={{ fontSize: '17px', color: danger ? '#ef4444' : 'var(--text-faint)' }} />}
    <span className="flex-1">{label}</span>
    {badge && <span className="text-[9px] font-bold px-1.5 py-0.5 rounded" style={{ backgroundColor: '#16a34a', color: '#fff' }}>New</span>}
    {kbd && <kbd className="text-[10px] px-1.5 py-0.5 rounded" style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--text-faint)', border: '1px solid var(--border-default)' }}>{kbd}</kbd>}
  </button>
);
const Divider = () => <hr className="my-1.5 border-0" style={{ borderTop: '1px solid var(--divider)' }} />;

export default function BlogDotsMenu({ blogId, authorId, author = {}, org = null, tags = [], hideHighlights, onToggleHighlights, canEdit = false }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [fAuthor, setFAuthor] = useState(false);
  const [isSelf, setIsSelf] = useState(false);
  const [fOrg, setFOrg] = useState(false);
  const [done, setDone] = useState(null);
  const [coAuthorVisible, setCoAuthorVisible] = useState(null); // null = not a co-author; true/false = show_on_profile
  const ref = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const flashTimer = useRef(null);
  const menuId = useId();
  const triggerId = useId();
  const ownsAuthor = !!user && user.id === authorId;
  const ownsPublication = !!org && canEdit;

  useEffect(() => {
    if (!open) return;
    const h = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);

  // When the menu opens (or its items change underneath focus), put focus on
  // the first item unless it is already inside the menu.
  useEffect(() => {
    if (!open || done || !menuRef.current) return;
    if (menuRef.current.contains(document.activeElement)) return;
    menuRef.current.querySelector('[role="menuitem"]')?.focus();
  }, [open, done, isSelf, coAuthorVisible, canEdit]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onKeyDown = (e) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key === 'Tab') {
      // Hand focus back to the trigger so the browser's default Tab moves on
      // from there, then close.
      triggerRef.current?.focus();
      setOpen(false);
      return;
    }
    const items = menuRef.current ? Array.from(menuRef.current.querySelectorAll('[role="menuitem"]')) : [];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    let next = null;
    if (e.key === 'ArrowDown') next = items[(i + 1) % items.length];
    else if (e.key === 'ArrowUp') next = items[(i - 1 + items.length) % items.length];
    else if (e.key === 'Home') next = items[0];
    else if (e.key === 'End') next = items[items.length - 1];
    if (next) { e.preventDefault(); next.focus(); }
  };

  // Ctrl/Cmd + / toggles highlights.
  useEffect(() => {
    const h = (e) => { if ((e.ctrlKey || e.metaKey) && e.key === '/') { e.preventDefault(); onToggleHighlights?.(); } };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onToggleHighlights]);

  // Resolve follow state on open.
  useEffect(() => {
    if (!open || !user) return;
    let cancelled = false;

    fetchFollowMenuState({
      authorUsername: author?.username,
      orgSlug: org?.slug,
      blogId,
      userId: user.id,
      authorId,
    }).then((state) => {
      if (cancelled) return;
      if ('fAuthor' in state) setFAuthor(state.fAuthor);
      if ('isSelf' in state) setIsSelf(state.isSelf);
      if ('fOrg' in state) setFOrg(state.fOrg);
      if ('coAuthorVisible' in state) setCoAuthorVisible(state.coAuthorVisible);
    });

    return () => { cancelled = true; };
  }, [open, user, author?.username, org?.slug, blogId, authorId]);

  useEffect(() => () => clearTimeout(flashTimer.current), []);

  const redirectToSignIn = () => {
    window.location.href = `/sign-in?next=${typeof window !== 'undefined' ? window.location.pathname : '/'}`;
  };
  const needAuth = () => { if (!user) { redirectToSignIn(); return true; } return false; };
  // The menu items unmount while the confirmation shows, so focus goes back to
  // the trigger and the message is announced through the status region.
  const flash = (message, error = false) => {
    clearTimeout(flashTimer.current);
    setDone({ message, error });
    triggerRef.current?.focus();
    flashTimer.current = setTimeout(() => { setDone(null); setOpen(false); }, error ? 1800 : 900);
  };

  const runAction = async (action, { rollback, onSuccess } = {}) => {
    const result = await action();
    if (result.status === 401) {
      rollback?.();
      redirectToSignIn();
      return null;
    }
    if (!result.ok) {
      rollback?.();
      flash(result.error, true);
      return null;
    }
    onSuccess?.(result);
    return result;
  };

  const handleToggleProfileVisibility = async () => {
    if (needAuth() || coAuthorVisible === null) return;
    const prev = coAuthorVisible;
    const next = !coAuthorVisible;
    setCoAuthorVisible(next);
    await runAction(() => toggleCoAuthorVisibility({ slugid: blogId, showOnProfile: next }), {
      rollback: () => setCoAuthorVisible(prev),
      onSuccess: () => flash(next ? 'Showing on your profile' : 'Hidden from your profile'),
    });
  };

  const handleShowLess = async () => {
    if (needAuth()) return;
    const signalResult = await runAction(() => showLess({ blogId, tags }));
    if (!signalResult) return;
    if (tags.length) {
      const interestsResult = await runAction(() => removeInterests(tags), {
        onSuccess: (res) => {
          if (Array.isArray(res.data?.interests)) {
            window.dispatchEvent(new CustomEvent('lixblogs:interests-changed', { detail: { interests: res.data.interests } }));
          }
        },
      });
      if (!interestsResult) return;
    }
    flash('We’ll show you less like this');
  };
  const toggleHi = () => { onToggleHighlights?.(); close(); };
  const handleFollowAuthor = async () => {
    if (needAuth() || fAuthor) return;
    const prev = fAuthor;
    setFAuthor(true);
    await runAction(() => followUser(author.username), {
      rollback: () => setFAuthor(prev),
      onSuccess: () => flash('Following'),
    });
  };
  const handleFollowOrg = async () => {
    if (needAuth() || fOrg) return;
    const prev = fOrg;
    setFOrg(true);
    await runAction(() => followOrg(org.slug), {
      rollback: () => setFOrg(prev),
      onSuccess: () => flash('Following'),
    });
  };
  const handleMuteAuthor = async () => {
    if (needAuth()) return;
    await runAction(() => muteTarget({ targetType: 'author', targetId: authorId }), {
      onSuccess: () => flash('Author muted'),
    });
  };
  const handleMuteOrg = async () => {
    if (needAuth()) return;
    await runAction(() => muteTarget({ targetType: 'org', targetId: org.id }), {
      onSuccess: () => flash('Publication muted'),
    });
  };
  const handleMuteTopics = async () => {
    if (needAuth()) return;
    let failed = 0;
    let lastError = '';
    for (const t of tags) {
      const result = await muteTarget({ targetType: 'tag', targetId: t, blogId });
      if (result.status === 401) return redirectToSignIn();
      if (!result.ok) {
        failed++;
        lastError = result.error;
      }
    }
    if (failed === tags.length) flash(lastError || 'Failed to mute topics', true);
    else if (failed > 0) flash('Some topics could not be muted', true);
    else flash('Topics muted');
  };
  const handleReport = async () => {
    if (needAuth()) return;
    if (!confirm('Report this story to the moderators?')) return;
    await runAction(() => reportBlog(blogId), {
      onSuccess: (res) => flash(res.already ? 'You already reported this story' : 'Reported, thank you'),
    });
  };

  return (
    <div className="relative" ref={ref}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        onClick={() => setOpen(o => !o)}
        onKeyDown={onKeyDown}
        aria-label="More options for this story"
        aria-haspopup="menu"
        aria-expanded={open && !done}
        aria-controls={open && !done ? menuId : undefined}
        className="flex items-center justify-center w-9 h-9 rounded-full transition-colors"
        style={{ color: 'var(--text-muted)' }}
        title="More"
        onMouseEnter={e => e.currentTarget.style.backgroundColor = 'var(--bg-hover)'}
        onMouseLeave={e => e.currentTarget.style.backgroundColor = 'transparent'}>
        <Icon name="ellipsis-horizontal" style={{ fontSize: '20px' }} />
      </button>
      {/* Always mounted so screen readers pick up the confirmation when it appears. */}
      <div
        role="status"
        className={done ? 'absolute right-0 bottom-11 z-50 w-64 rounded-xl px-4 py-3 text-[13px] flex items-center gap-2' : 'sr-only'}
        style={done ? { color: 'var(--text-muted)', backgroundColor: 'var(--dropdown-bg, var(--bg-surface))', border: '1px solid var(--border-default)', boxShadow: '0 12px 40px rgba(0,0,0,0.35)' } : undefined}>
        {done && <><Icon name={done.error ? 'alert-circle' : 'checkmark-circle'} style={{ fontSize: '16px', color: done.error ? '#ef4444' : '#16a34a' }} /> {done.message}</>}
      </div>
      {open && !done && (
        <div ref={menuRef} id={menuId} role="menu" aria-labelledby={triggerId} onKeyDown={onKeyDown} className="absolute right-0 bottom-11 z-50 w-64 rounded-xl py-1.5" style={{ backgroundColor: 'var(--dropdown-bg, var(--bg-surface))', border: '1px solid var(--border-default)', boxShadow: '0 12px 40px rgba(0,0,0,0.35)' }}>
          {!isSelf && <Row icon="thumbs-down-outline" label="Show less like this" onClick={handleShowLess} />}
          <Row icon={hideHighlights ? 'eye-outline' : 'color-wand-outline'} label={hideHighlights ? 'Show highlights' : 'Hide highlights'} onClick={toggleHi} kbd="Ctrl /" />
          {coAuthorVisible !== null && (
            <Row
              icon={coAuthorVisible ? 'eye-off-outline' : 'person-outline'}
              label={coAuthorVisible ? 'Hide from my profile' : 'Show on my profile'}
              onClick={handleToggleProfileVisibility}
            />
          )}
          <Divider />
          {canEdit ? (
            <>
              <Row icon="create-outline" label="Edit story" onClick={() => { window.location.href = `/edit/${blogId}`; }} />
              <Row icon="options-outline" label="Story settings" onClick={() => { window.location.href = `/edit/${blogId}?panel=settings`; }} />
              {ownsPublication && <Row icon="business-outline" label="Publication settings" onClick={() => { window.location.href = `/settings/org/${org.slug}`; }} />}
            </>
          ) : (
            <>
              {!ownsAuthor && !isSelf && <Row label={fAuthor ? `Following ${author.display_name || author.username}` : `Follow ${author.display_name || author.username}`} onClick={handleFollowAuthor} disabled={fAuthor} />}
              {org && !ownsPublication && <Row label={fOrg ? `Following ${org.name}` : `Follow ${org.name}`} onClick={handleFollowOrg} disabled={fOrg} />}
              <Divider />
              {!ownsAuthor && !isSelf && <Row label="Mute author" onClick={handleMuteAuthor} />}
              {org && !ownsPublication && <Row label="Mute publication" onClick={handleMuteOrg} />}
              {tags.length > 0 && <Row label="Mute topics" onClick={handleMuteTopics} badge />}
              <Divider />
              <Row label="Report story…" onClick={handleReport} danger />
            </>
          )}
        </div>
      )}
    </div>
  );
}
