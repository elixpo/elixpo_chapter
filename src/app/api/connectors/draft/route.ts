import { getArtifact } from "@/lib/agent/artifacts";
import { createDraft } from "@/lib/connectors/blogs";
import { bearer, listConnectors } from "@/lib/connectors/store";
import { HttpError, json, rateLimit, readJson, text, withUser } from "@/lib/server/http";

/** Saves a document artifact as a private LixBlogs draft. The person pressed the button, so nothing is asked again. */
export const POST = withUser(async (request, user) => {
  await rateLimit(`draft:${user.id}`, 20, 600);
  const artifact = await getArtifact(user.id, text((await readJson(request)).artifact_id, "Artifact", 64));
  if (artifact.kind !== "markdown") throw new HttpError(400, "Only a document can become a draft.", "bad_request");
  const row = (await listConnectors(user.id)).find((r) => r.kind === "blogs" && r.enabled);
  if (!row) throw new HttpError(409, "Connect LixBlogs in Settings first.", "not_connected");
  // The title is a field of its own there, so a matching first heading is dropped.
  const [, heading, rest] = /^#\s+(.+)\n?([\s\S]*)$/.exec(artifact.content.trim()) ?? [];
  const draft = await createDraft(
    await bearer(row),
    { title: (heading ?? artifact.title).slice(0, 150), content: heading ? rest : artifact.content },
    // Pressing twice on the same version makes one draft.
    `chat-${artifact.id}-${artifact.version}`,
  );
  return json({ url: draft.editUrl });
});
