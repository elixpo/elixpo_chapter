export const MODERATION_HOLD_STATUS = 'under_review';

export const MODERATION_HOLD_MESSAGE =
  'This post is hidden for moderation review. A maintainer must restore it before it can be published.';

export function isModerationHeld(blog) {
  return blog?.status === MODERATION_HOLD_STATUS;
}
