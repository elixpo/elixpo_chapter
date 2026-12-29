'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { generateBlogBanner } from '../../../src/utils/pixelAvatar';
import '../../../src/styles/editor/editor.css';
import '../../../src/styles/katex-fonts.css';

const BlogPreview = dynamic(() => import('../../../src/components/Editor/BlogPreview'), {
  ssr: false,
  loading: () => (
    <div className="py-20 text-center text-[14px]" style={{ color: 'var(--text-muted)' }}>
      Loading preview…
    </div>
  ),
});

function statusBadge(status) {
  switch (status) {
    case 'scheduled':
      return { label: 'Scheduled preview', bg: 'rgba(59, 130, 246, 0.14)', color: '#60a5fa' };
    case 'published':
      return { label: 'Draft changes preview', bg: 'rgba(16, 185, 129, 0.14)', color: '#34d399' };
    case 'unlisted':
      return { label: 'Unlisted preview', bg: 'rgba(16, 185, 129, 0.14)', color: '#34d399' };
    default:
      return { label: 'Draft preview', bg: 'rgba(251, 191, 36, 0.16)', color: '#fbbf24' };
  }
}

export default function DraftPreviewPageClient({ state, blog, preview, canEdit }) {
  if (state !== 'ready' || !blog) {
    return (
      <div
        className="min-h-screen flex items-center justify-center px-4"
        style={{ backgroundColor: 'var(--bg-app)', color: 'var(--text-primary)' }}
      >
        <div
          className="max-w-md w-full rounded-2xl p-8 text-center"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
          }}
        >
          <div
            className="mx-auto mb-4 h-11 w-11 rounded-full flex items-center justify-center"
            style={{ backgroundColor: 'rgba(251, 191, 36, 0.12)' }}
          >
            <ion-icon name="time-outline" style={{ fontSize: '22px', color: '#fbbf24' }} />
          </div>
          <h1 className="text-[20px] font-semibold mb-2">This preview link is unavailable</h1>
          <p className="text-[14px] leading-relaxed mb-6" style={{ color: 'var(--text-muted)' }}>
            The link may have expired, been revoked by the author, or never existed.
            Ask the author for a fresh preview link if you still need to review this story.
          </p>
          <Link
            href="/"
            className="inline-flex items-center justify-center px-4 py-2 rounded-lg text-[13px] font-medium"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-primary)',
            }}
          >
            Go to LixBlogs
          </Link>
        </div>
      </div>
    );
  }

  const badge = statusBadge(blog.status);
  const expiresLabel = preview?.expiresAt
    ? new Date(preview.expiresAt * 1000).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : '';

  return (
    <div className="min-h-screen" style={{ backgroundColor: 'var(--bg-app)' }}>
      <div
        className="sticky top-0 z-40 border-b"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-default)',
        }}
      >
        <div className="max-w-4xl mx-auto px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 min-w-0">
            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold"
              style={{ backgroundColor: badge.bg, color: badge.color }}
            >
              <ion-icon name="eye-outline" style={{ fontSize: '13px' }} />
              {badge.label}
            </span>
            <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              Read-only guest preview
              {expiresLabel ? ` · Expires ${expiresLabel}` : ''}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {canEdit && (
              <Link
                href={`/edit/${encodeURIComponent(blog.id)}`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                <ion-icon name="create-outline" style={{ fontSize: '14px' }} />
                Open in editor
              </Link>
            )}
          </div>
        </div>
        <p
          className="text-center text-[11px] py-1 px-4"
          style={{ color: 'var(--text-faint)', backgroundColor: 'var(--bg-elevated)' }}
        >
          You are viewing an unpublished snapshot shared by link. Changes are not public and this page is excluded from search engines.
        </p>
      </div>

      <main className="py-8">
        <BlogPreview
          title={blog.title}
          subtitle={blog.subtitle}
          pageEmoji={blog.page_emoji}
          tags={blog.tags || []}
          blocks={blog.blocks || []}
          coverPreview={blog.cover_image_r2_key || generateBlogBanner(blog.id || blog.slug)}
          coverPos={{ x: blog.cover_pos_x ?? 50, y: blog.cover_pos_y ?? 50 }}
          coverZoom={blog.cover_zoom ?? 1}
          paywalled={false}
          user={{
            username: blog.author_username,
            display_name: blog.author_name,
            designation: blog.author_designation,
            avatar_url: blog.author_avatar,
          }}
          anonymous={!!blog.secret}
          readerMode
          org={blog.org || null}
          coAuthorCount={blog.co_author_count || 0}
          coAuthors={blog.co_authors || []}
          wordCount={blog.word_count || 0}
          readTimeMinutes={blog.read_time_minutes || 0}
          memberOnly={false}
          publishedAt={blog.published_at}
          followSlot={null}
        />
      </main>
    </div>
  );
}
