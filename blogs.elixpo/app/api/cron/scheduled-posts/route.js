export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { getDB } from '../../../../lib/cloudflare';
import { publishDueScheduledPosts } from '../../../../lib/scheduledPosts';
import { cleanupExpiredPreviewLinks } from '../../../../lib/draftPreview';

async function runScheduledPosts(request) {
  const secret = process.env.CRON_SECRET || '';
  if (!secret || request.headers.get('Authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const db = getDB();
    const now = Math.floor(Date.now() / 1000);
    const result = await publishDueScheduledPosts(db, { now });
    const cleanedPreviewLinks = await cleanupExpiredPreviewLinks(db, { now });
    return NextResponse.json({ ok: true, ...result, cleanedPreviewLinks });
  } catch (error) {
    console.error('[scheduled-posts cron] failed:', error?.message || error);
    return NextResponse.json({ error: 'Scheduled posts could not be published' }, { status: 500 });
  }
}

export async function GET(request) {
  return runScheduledPosts(request);
}

export async function POST(request) {
  return runScheduledPosts(request);
}
