'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

const EXPIRY_OPTIONS = [
  { value: 1, label: '1 hour' },
  { value: 24, label: '24 hours' },
  { value: 72, label: '3 days' },
  { value: 168, label: '7 days' },
  { value: 720, label: '30 days' },
];

function statusStyles(status) {
  if (status === 'active') return { bg: 'rgba(16, 185, 129, 0.12)', color: '#10b981', label: 'Active' };
  if (status === 'revoked') return { bg: 'rgba(239, 68, 68, 0.12)', color: '#ef4444', label: 'Revoked' };
  return { bg: 'rgba(251, 191, 36, 0.12)', color: '#d97706', label: 'Expired' };
}

function formatTimestamp(seconds) {
  if (!seconds) return '';
  return new Date(seconds * 1000).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function DraftPreviewModal({
  open,
  onClose,
  blogId,
  blogStatus = 'draft',
  hasUnsavedChanges = false,
  onSaveBeforeCreate = null,
  publicPath = null,
}) {
  const [expiresInHours, setExpiresInHours] = useState(72);
  const [links, setLinks] = useState([]);
  const [freshUrls, setFreshUrls] = useState({});
  const [maxActiveLinks, setMaxActiveLinks] = useState(25);
  const [resolvedPublicPath, setResolvedPublicPath] = useState(publicPath);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState(null);
  const [copiedKey, setCopiedKey] = useState(null);
  const [error, setError] = useState('');
  const dialogRef = useRef(null);
  const copyTimerRef = useRef(null);

  const isPubliclyReadable = (blogStatus === 'published' || blogStatus === 'unlisted') && resolvedPublicPath;

  useEffect(() => {
    if (!open || !blogId) return;
    let active = true;
    setLoading(true);
    setError('');
    fetch(`/api/blogs/${encodeURIComponent(blogId)}/preview-links`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not load preview links');
        return data;
      })
      .then((data) => {
        if (!active) return;
        setLinks(Array.isArray(data.links) ? data.links : []);
        if (data.maxActiveLinks) setMaxActiveLinks(data.maxActiveLinks);
        setResolvedPublicPath(data.publicPath || publicPath || null);
      })
      .catch((err) => {
        if (active) setError(err.message || 'Could not load preview links');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [open, blogId, publicPath]);

  useEffect(() => {
    if (!open) return undefined;
    function handleKeyDown(event) {
      if (event.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const copyUrl = useCallback(async (url, key) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setError('Could not copy to clipboard. Select and copy the link manually.');
    }
  }, []);

  const handleCreate = async () => {
    if (creating || !blogId) return;
    setCreating(true);
    setError('');
    try {
      if (hasUnsavedChanges && onSaveBeforeCreate) {
        const saved = await onSaveBeforeCreate();
        if (!saved) {
          throw new Error('Could not save your latest changes. Save your draft before sharing a preview link.');
        }
      }
      const res = await fetch(`/api/blogs/${encodeURIComponent(blogId)}/preview-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresInHours }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to create preview link');

      setLinks((prev) => [data.link, ...prev]);
      setFreshUrls((prev) => ({ ...prev, [data.link.id]: data.url }));
      await copyUrl(data.url, data.link.id);
    } catch (err) {
      setError(err.message || 'Failed to create preview link');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (linkId) => {
    if (revokingId) return;
    setRevokingId(linkId);
    setError('');
    try {
      const res = await fetch(
        `/api/blogs/${encodeURIComponent(blogId)}/preview-links/${encodeURIComponent(linkId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to revoke preview link');
      setLinks((prev) => prev.map((link) => (
        link.id === linkId
          ? { ...link, status: 'revoked', revokedAt: data.revokedAt || link.revokedAt }
          : link
      )));
    } catch (err) {
      setError(err.message || 'Failed to revoke preview link');
    } finally {
      setRevokingId(null);
    }
  };

  if (!open) return null;

  const activeCount = links.filter((l) => l.status === 'active').length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.55)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="draft-preview-modal-title"
        className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-2xl p-5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-default)',
          boxShadow: '0 24px 64px rgba(0,0,0,0.4)',
        }}
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <div>
            <h2 id="draft-preview-modal-title" className="text-[16px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              Share draft preview
            </h2>
            <p className="text-[12px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
              Anyone with a preview link can read this story read-only until it expires or you revoke it.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close preview link dialog"
            className="p-1.5 rounded-lg hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <ion-icon name="close-outline" style={{ fontSize: '20px' }} />
          </button>
        </div>

        {error && (
          <div
            className="mb-4 rounded-lg px-3 py-2.5 text-[12px]"
            style={{
              backgroundColor: 'rgba(239, 68, 68, 0.1)',
              border: '1px solid rgba(239, 68, 68, 0.25)',
              color: '#ef4444',
            }}
            role="alert"
          >
            {error}
          </div>
        )}

        {hasUnsavedChanges && (
          <div
            className="mb-4 rounded-lg px-3 py-2.5 text-[12px] flex items-start gap-2"
            style={{
              backgroundColor: 'rgba(251, 191, 36, 0.1)',
              border: '1px solid rgba(251, 191, 36, 0.25)',
              color: 'var(--text-primary)',
            }}
          >
            <ion-icon name="cloud-upload-outline" style={{ fontSize: '16px', color: '#f59e0b', marginTop: '1px' }} />
            <span>You have unsaved edits. They will be saved to your draft before creating the link so reviewers see the latest version.</span>
          </div>
        )}

        <div className="flex items-end gap-2 mb-5">
          <label className="flex-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            <span className="block mb-1.5 font-medium">Link expires in</span>
            <select
              value={expiresInHours}
              onChange={(e) => setExpiresInHours(Number(e.target.value))}
              className="w-full h-10 rounded-lg px-3 text-[13px]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            >
              {EXPIRY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={handleCreate}
            disabled={creating}
            className="h-10 px-4 rounded-lg text-[13px] font-medium flex items-center gap-2"
            style={{
              backgroundColor: '#9b7bf7',
              color: '#ffffff',
              opacity: creating ? 0.65 : 1,
            }}
          >
            <ion-icon name={creating ? 'hourglass-outline' : 'link-outline'} style={{ fontSize: '15px' }} />
            {creating
              ? (hasUnsavedChanges ? 'Saving…' : 'Creating…')
              : (hasUnsavedChanges ? 'Save & create link' : 'Create preview link')}
          </button>
        </div>

        <div className="flex items-center justify-between mb-2">
          <p className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-faint)' }}>
            Preview links ({activeCount}/{maxActiveLinks} active)
          </p>
        </div>

        <div className="space-y-2 mb-5">
          {loading ? (
            <p className="text-[12px] py-4 text-center" style={{ color: 'var(--text-faint)' }}>Loading preview links…</p>
          ) : links.length === 0 ? (
            <p className="text-[12px] py-4 text-center" style={{ color: 'var(--text-faint)' }}>
              No preview links yet. Create one above to share this story without publishing it.
            </p>
          ) : (
            links.map((link) => {
              const badge = statusStyles(link.status);
              const freshUrl = link.status === 'active' ? freshUrls[link.id] : null;
              return (
                <div
                  key={link.id}
                  className="rounded-xl p-3"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-default)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="px-2 py-0.5 rounded-full text-[10px] font-semibold"
                        style={{ backgroundColor: badge.bg, color: badge.color }}
                      >
                        {badge.label}
                      </span>
                      <span className="text-[12px] font-mono truncate" style={{ color: 'var(--text-primary)' }}>
                        {link.tokenPrefix}…
                      </span>
                    </div>
                    {link.status === 'active' ? (
                      <div className="flex items-center gap-1.5 shrink-0">
                        {freshUrl && (
                          <button
                            type="button"
                            onClick={() => copyUrl(freshUrl, link.id)}
                            className="px-2.5 py-1 rounded-lg text-[11px] font-medium"
                            style={{
                              backgroundColor: 'rgba(155, 123, 247, 0.14)',
                              color: '#9b7bf7',
                            }}
                          >
                            {copiedKey === link.id ? 'Copied!' : 'Copy link'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleRevoke(link.id)}
                          disabled={revokingId === link.id}
                          className="px-2.5 py-1 rounded-lg text-[11px] font-medium"
                          style={{ color: '#ef4444', backgroundColor: 'rgba(239, 68, 68, 0.08)' }}
                        >
                          {revokingId === link.id ? 'Revoking…' : 'Revoke'}
                        </button>
                      </div>
                    ) : null}
                  </div>
                  {freshUrl && (
                    <p className="mt-2 text-[11px] font-mono break-all" style={{ color: '#9b7bf7' }}>
                      {freshUrl}
                    </p>
                  )}
                  <p className="mt-1.5 text-[11px]" style={{ color: 'var(--text-faint)' }}>
                    Expires {formatTimestamp(link.expiresAt)} · {link.viewCount || 0} view{(link.viewCount || 0) === 1 ? '' : 's'}
                    {link.status === 'active' && !freshUrl ? ' · Full URL is only shown when created' : ''}
                  </p>
                </div>
              );
            })
          )}
        </div>

        {isPubliclyReadable && (
          <div
            className="rounded-xl px-3 py-2.5 flex items-center justify-between gap-3"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-default)',
            }}
          >
            <p className="text-[12px] truncate" style={{ color: 'var(--text-muted)' }}>
              Public story URL is live
            </p>
            <button
              type="button"
              onClick={() => copyUrl(`${window.location.origin}${resolvedPublicPath}`, 'public')}
              className="text-[12px] font-medium shrink-0"
              style={{ color: '#9b7bf7' }}
            >
              {copiedKey === 'public' ? 'Copied!' : 'Copy public link'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
