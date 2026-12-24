import { listVersions, restoreVersion } from "@/lib/agent/artifacts";
import { HttpError, json, readJson, withUser } from "@/lib/server/http";

type P = { id: string };

export const GET = withUser<P>(async (_request, user, { id }) => json({ versions: await listVersions(user.id, id) }));

/** Restores an old version by adding it again as the newest. */
export const POST = withUser<P>(async (request, user, { id }) => {
  const { version } = await readJson(request);
  if (!Number.isInteger(version)) throw new HttpError(400, "Choose a version.", "bad_request");
  return json({ artifact: await restoreVersion(user.id, id, version as number) });
});
