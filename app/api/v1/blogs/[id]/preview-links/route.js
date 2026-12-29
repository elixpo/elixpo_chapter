export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { authorizeApiRequest } from '../../../../../../lib/api/v1/authorize';
import { recordApiAudit } from '../../../../../../lib/api/v1/operations';
import { blogEntityTag } from '../../../../../../lib/api/v1/entityTag';
import { checkIfMatch } from '../../../../../../lib/api/v1/preconditions';
import { apiError, apiSuccess, requestContext } from '../../../../../../lib/api/v1/responses';
import { canEditBlog } from '../../../../../../lib/permissions';
import {
  createPreviewLink,
  listPreviewLinks,
  MAX_ACTIVE_LINKS_PER_BLOG,
  MAX_EXPIRY_HOURS,
  parseExpiresInHours,
} from '../../../../../../lib/draftPreview';

async function findEditableBlog(db, id, userId) {
  const blog = await db.prepare('SELECT * FROM blogs WHERE id = ? AND deleted_at IS NULL').bind(id).first();
  if (!blog) return null;
  if (!(await canEditBlog(db, id, userId)).ok) return null;
  return blog;
}

export async function GET(request, { params }) {
  const context = requestContext();
  const authorized = await authorizeApiRequest(request, context, ['lixblogs:blog:read'], 'blogs.preview_links.list');
  if (authorized.response) return authorized.response;
  const { auth, db, rateHeaders } = authorized;
  const { id } = await params;

  const blog = await findEditableBlog(db, id, auth.userId);
  if (!blog) return apiError(context, 'blog_not_found', 'The blog was not found.', 404, { headers: rateHeaders });

  const links = await listPreviewLinks(db, { blogId: id });
  await recordApiAudit(db, {
    requestId: context.requestId,
    userId: auth.userId,
    clientId: auth.clientId,
    action: 'blogs.preview_links.list',
    resourceType: 'blog',
    resourceId: id,
  });
  return apiSuccess(context, links, { headers: rateHeaders });
}

export async function POST(request, { params }) {
  const context = requestContext();
  const authorized = await authorizeApiRequest(request, context, ['lixblogs:blog:write'], 'blogs.preview_links.create');
  if (authorized.response) return authorized.response;
  const { auth, db, rateHeaders } = authorized;
  const { id } = await params;

  const blog = await findEditableBlog(db, id, auth.userId);
  if (!blog) return apiError(context, 'blog_not_found', 'The blog was not found.', 404, { headers: rateHeaders });

  const precondition = await checkIfMatch(request, blog);
  if (!precondition.ok) {
    return apiError(context, precondition.code, 'The blog changed after it was loaded.', precondition.status, {
      details: { currentEtag: precondition.current },
      headers: { ...rateHeaders, ETag: precondition.current },
    });
  }

  const body = await request.json().catch(() => ({}));
  const parsed = parseExpiresInHours(body?.expiresInHours);
  if (!parsed.ok) {
    return apiError(context, 'invalid_expiry', `expiresInHours must be an integer between 1 and ${MAX_EXPIRY_HOURS}.`, 400, { headers: rateHeaders });
  }

  const result = await createPreviewLink(db, {
    blogId: id,
    userId: auth.userId,
    expiresInHours: parsed.hours,
  });
  if (!result.ok) {
    return apiError(context, result.code, result.error, result.status, { headers: rateHeaders });
  }

  await recordApiAudit(db, {
    requestId: context.requestId,
    userId: auth.userId,
    clientId: auth.clientId,
    action: 'blogs.preview_links.create',
    resourceType: 'blog_preview_link',
    resourceId: result.link.id,
  });

  const origin = new URL(request.url).origin;
  return apiSuccess(context, {
    ...result.link,
    token: result.token,
    path: result.path,
    url: `${origin}${result.path}`,
    maxActiveLinks: MAX_ACTIVE_LINKS_PER_BLOG,
  }, { status: 201, headers: { ...rateHeaders, ETag: await blogEntityTag(blog) } });
}
