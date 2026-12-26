import { sendPull } from "@/lib/code/pull";
import { requireSession } from "@/lib/code/sessions";
import { json, rateLimit, readJson, text, withUser } from "@/lib/server/http";

/** Puts the changes on a branch and opens a pull request. The page asks the person first. */
export const POST = withUser<{ id: string }>(async (request, user, { id }) => {
  const session = await requireSession(user.id, id);
  await rateLimit(`code-pull:${user.id}`, 6, 60);
  const raw = await readJson(request);
  return json(
    await sendPull(session, {
      title: text(raw.title, "A title", 200),
      body: text(raw.description, "The description", 20_000, false),
    }),
  );
});
