import { constantTimeEqual } from "@/lib/server/crypto";
import { getEnv } from "@/lib/server/env";
import { errorResponse, HttpError } from "@/lib/server/http";

/** Wraps a route for operators. Without MODERATION_SECRET set, nobody gets in. */
export const withOperator =
  <P extends Record<string, string>>(handler: (request: Request, params: P) => Promise<Response>) =>
  async (request: Request, context: { params: Promise<P> }): Promise<Response> => {
    try {
      const { MODERATION_SECRET } = await getEnv();
      const given = request.headers.get("authorization") ?? "";
      if (!MODERATION_SECRET || !constantTimeEqual(given, `Bearer ${MODERATION_SECRET}`)) {
        throw new HttpError(401, "Unauthorized.", "unauthorized");
      }
      return await handler(request, await context.params);
    } catch (error) {
      return errorResponse(error);
    }
  };
