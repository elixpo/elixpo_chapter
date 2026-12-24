import { readArchive } from "@/lib/code/changes";
import { withMachine } from "@/lib/code/machine";
import { finishedTree, requireSession } from "@/lib/code/sessions";
import { HttpError, rateLimit, withUser } from "@/lib/server/http";

type Params = { id: string };

const file = (body: BodyInit, title: string, extension: string, type: string) =>
  new Response(body, {
    headers: {
      "Content-Type": type,
      "Content-Disposition": `attachment; filename="${
        title
          .replace(/[^\w -]+/g, "")
          .trim()
          .slice(0, 60) || "changes"
      }.${extension}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });

/** The changes as a patch for `git apply`. */
export const GET = withUser<Params>(async (_request, user, { id }) => {
  const session = await requireSession(user.id, id);
  if (!session.patch) throw new HttpError(400, "Nothing has changed yet.", "empty");
  if (session.patch_cut) {
    throw new HttpError(413, "The patch is too large to download. Download the project as a zip instead.", "too_large");
  }
  return file(session.patch, session.title, "patch", "text/plain; charset=utf-8");
});

/** The whole project as a zip. It wakes the sandbox, so it is not a plain link. */
export const POST = withUser<Params>(async (_request, user, { id }) => {
  const session = await requireSession(user.id, id);
  await rateLimit(`code-zip:${user.id}`, 6, 60);
  const tree = await finishedTree(session);
  const bytes = await withMachine(session, (machine) => readArchive(machine, tree));
  return file(bytes, session.title, "zip", "application/zip");
});
