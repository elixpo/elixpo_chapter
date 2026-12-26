import { getArtifact, updateArtifact } from "@/lib/agent/artifacts";
import { json, readJson, text, withUser } from "@/lib/server/http";

type P = { id: string };

export const GET = withUser<P>(async (request, user, { id }) => {
  const version = Number(new URL(request.url).searchParams.get("version")) || undefined;
  return json({ artifact: await getArtifact(user.id, id, version) });
});

export const PUT = withUser<P>(async (request, user, { id }) => {
  const body = await readJson(request);
  return json({ artifact: await updateArtifact(user.id, id, { content: text(body.content, "Content", 200_000) }) });
});
