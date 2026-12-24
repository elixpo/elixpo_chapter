import { withOperator } from "@/lib/publish/operator";
import { moderate } from "@/lib/publish/store";
import { HttpError, json, readJson, text } from "@/lib/server/http";

/** Takes a page down, brings it back, or closes its reports. See docs/PUBLISHING.md. */
export const POST = withOperator<{ slug: string }>(async (request, { slug }) => {
  const body = await readJson(request);
  const { action } = body;
  if (action !== "take_down" && action !== "restore" && action !== "dismiss") {
    throw new HttpError(400, "action must be take_down, restore or dismiss.", "bad_request");
  }
  return json(await moderate(slug, action, text(body.reason, "Reason", 300, action === "take_down")));
});
