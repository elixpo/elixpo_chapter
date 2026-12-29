export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { authorizeApiRequest } from '../../../../../../../lib/api/v1/authorize';
import { recordApiAudit } from '../../../../../../../lib/api/v1/operations';
import { blogEntityTag } from '../../../../../../../lib/api/v1/entityTag';
import { checkIfMatch } from '../../../../../../../lib/api/v1/preconditions';
import { apiError, apiSuccess, requestContext } from '../../../../../../../lib/api/v1/responses';
import { canEditBlog } from '../../../../../../../lib/permissions';
import { revokePreviewLink } from '../../../../../../../lib/draftPreview';

export async function DELETE(request, { params }) {
  const context = requestContext();
  const authorized = await authorizeApiRequest(request, context, ['lixblogs:blog:write'], 'blogs.preview_links.revoke');
  if (authorized.response) return authorized.response;
  const { auth, db, rateHeaders } = authorized;
  const { id, linkId } = await params;

  const blog = await db.prepare('SELECT * FROM blogs WHERE id = ? AND deleted_at IS NULL').bind(id).first();
  if (!blog || !(await canEditBlog(db, id, auth.userId)).ok) {
    return apiError(context, 'blog_not_found', 'The blog was not found.', 404, { headers: rateHeaders });
  }

  const precondition = await checkIfMatch(request, blog);
  if (!precondition.ok) {
    return apiError(context, precondition.code, 'The blog changed after it was loaded.', precondition.status, {
      details: { currentEtag: precondition.current },
      headers: { ...rateHeaders, ETag: precondition.current },
    });
  }

  const result = await revokePreviewLink(db, { blogId: id, linkId });
  if (!result.ok) {
    return apiError(context, result.code, result.error, result.status, { headers: rateHeaders });
  }

  await recordApiAudit(db, {
    requestId: context.requestId,
    userId: auth.userId,
    clientId: auth.clientId,
    action: 'blogs.preview_links.revoke',
    resourceType: 'blog_preview_link',
    resourceId: linkId,
  });

  return apiSuccess(context, { id: linkId, revoked: true, revokedAt: result.revokedAt }, { headers: { ...rateHeaders, ETag: await blogEntityTag(blog) } });
}
