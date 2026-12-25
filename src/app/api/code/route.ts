import { getPlan } from "@/lib/billing/usage";
import { isPrivate, parseRepo } from "@/lib/code/github";
import { openNew } from "@/lib/code/machine";
import { startSoon } from "@/lib/code/rooms";
import { UPLOAD } from "@/lib/code/scripts";
import {
  addTurn,
  checkChoice,
  checkRoom,
  createSession,
  deleteSession,
  listSessions,
  requireOn,
  requireSession,
} from "@/lib/code/sessions";
import { writeFile } from "@/lib/sandbox/client";
import { HttpError, json, rateLimit, readJson, text, withUser } from "@/lib/server/http";

const MAX_ZIP = 25 * 1024 * 1024;

export const GET = withUser(async (_request, user) => json({ sessions: await listSessions(user.id) }));

/** Starts a session with its first request. A project comes as a form with a zip file. */
export const POST = withUser(async (request, user) => {
  await requireOn();
  await rateLimit(`code-start:${user.id}`, 10, 60);
  let raw: Record<string, unknown>;
  let zip: ArrayBuffer | null = null;
  if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
    const tooLarge = new HttpError(413, "A zip file can be up to 25 MB.", "too_large");
    if (Number(request.headers.get("content-length")) > MAX_ZIP + 100_000) throw tooLarge;
    const form = await request.formData();
    raw = Object.fromEntries([...form].filter(([, value]) => typeof value === "string"));
    const file = form.get("file");
    if (!(file instanceof File)) throw new HttpError(400, "Choose a zip file.", "bad_request");
    if (file.size > MAX_ZIP) throw tooLarge;
    zip = await file.arrayBuffer();
    const head = new Uint8Array(zip.slice(0, 4));
    if (head[0] !== 0x50 || head[1] !== 0x4b) throw new HttpError(415, "That is not a zip file.", "bad_file");
  } else raw = await readJson(request);

  const task = text(raw.text, "A request", 20_000);
  const plan = await getPlan(user.id);
  const choice = checkChoice(plan, raw);
  const place = raw.repo ? parseRepo(text(raw.repo, "Repository", 300)) : null;
  await checkRoom(user.id, plan, true);
  const id = await createSession({
    userId: user.id,
    request: task,
    source: zip ? "zip" : place ? "github" : "empty",
    repo: place?.repo,
    private: place ? await isPrivate(user.id, place.repo) : false,
    branch: place?.branch,
    choice,
  });
  try {
    if (zip) await writeFile((await openNew({ id, user_id: user.id })).machine, UPLOAD, zip);
    const turn = await addTurn({ id, user_id: user.id }, task, choice);
    await startSoon(turn);
    return json({ id, turn }, { status: 201 });
  } catch (error) {
    await deleteSession(await requireSession(user.id, id));
    throw error;
  }
});
