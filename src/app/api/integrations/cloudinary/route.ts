import { connectionStatus, disconnect, setConnectionEnabled } from "@/lib/server/cloudinary-connection";
import { HttpError, json, readJson, withUser } from "@/lib/server/http";

export const GET = withUser(async (_request, user) => json(await connectionStatus(user.id)));

export const PATCH = withUser(async (request, user) => {
  const { enabled } = await readJson(request);
  if (typeof enabled !== "boolean") throw new HttpError(400, "Choose where to save new files.", "bad_request");
  await setConnectionEnabled(user.id, enabled);
  return json(await connectionStatus(user.id));
});

export const DELETE = withUser(async (_request, user) => {
  await disconnect(user.id);
  return json(await connectionStatus(user.id));
});
