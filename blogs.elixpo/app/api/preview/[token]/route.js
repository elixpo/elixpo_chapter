export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { getDB } from '../../../../lib/cloudflare';
import { resolvePreviewToken } from '../../../../lib/draftPreview';

const PREVIEW_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

export async function GET(request, { params }) {
  const { token } = await params;
  try {
    const result = await resolvePreviewToken(getDB(), token);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status, headers: PREVIEW_HEADERS });
    }
    return NextResponse.json(
      { blog: result.blog, preview: result.preview },
      { headers: PREVIEW_HEADERS },
    );
  } catch (err) {
    console.error('[preview] resolve failed:', err?.message || err);
    return NextResponse.json(
      { error: 'Preview link is invalid, expired, or revoked' },
      { status: 500, headers: PREVIEW_HEADERS },
    );
  }
}
