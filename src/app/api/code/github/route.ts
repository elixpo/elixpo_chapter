import { connectGithub, disconnectGithub, githubLogin, listRepos } from "@/lib/code/github";
import { json, rateLimit, readJson, text, withUser } from "@/lib/server/http";

/** The connected account, and with ?repos its repositories. The token is never sent back. */
export const GET = withUser(async (request, user) => {
  const login = await githubLogin(user.id);
  const repos = login && new URL(request.url).searchParams.has("repos") ? await listRepos(user.id) : [];
  return json({ login, repos });
});

export const PUT = withUser(async (request, user) => {
  await rateLimit(`github:${user.id}`, 10, 60);
  return json(await connectGithub(user.id, text((await readJson(request)).token, "A token", 300)));
});

export const DELETE = withUser(async (_request, user) => {
  await disconnectGithub(user.id);
  return new Response(null, { status: 204 });
});
