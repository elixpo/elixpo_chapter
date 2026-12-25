import { publish, publishedState, unpublish } from "@/lib/publish/store";
import { HttpError, json, rateLimit, readJson, withUser } from "@/lib/server/http";

type P = { id: string };

export const GET = withUser<P>(async (_request, user, { id }) =>
  json({ published: await publishedState(user.id, id) }),
);

export const PUT = withUser<P>(async (request, user, { id }) => {
  await rateLimit(`publish:${user.id}`, 30, 600);
  const { version, indexed } = await readJson(request);
  if (version !== undefined && !Number.isInteger(version)) {
    throw new HttpError(400, "Choose a version.", "bad_request");
  }
  return json({
    published: await publish(user.id, id, {
      version: version as number | undefined,
      indexed: typeof indexed === "boolean" ? indexed : undefined,
    }),
  });
});

export const DELETE = withUser<P>(async (_request, user, { id }) => {
  await unpublish(user.id, id);
  return new Response(null, { status: 204 });
});
