import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { readFiles } from "./changes";
import { checkBranch, githubLogin, openPull, pushFiles } from "./github";
import { withMachine } from "./machine";
import { type CodeSession, finishedTree } from "./sessions";

/** A branch name from the title of the session, unlike any other. */
export const suggestBranch = (session: Pick<CodeSession, "id" | "title">) => {
  const words = session.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const end = session.id
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 6);
  return `crumb/${words ? `${words}-` : ""}${end}`;
};

/**
 * Puts the changes on a branch and opens a pull request, or adds them to the one
 * there is. Only the files leave the sandbox. GitHub is told from here.
 */
export async function sendPull(
  session: CodeSession,
  input: { title: string; body: string },
): Promise<{ url: string; branch: string }> {
  const { repo, base_sha: base, local_base: localBase, branch: into } = session;
  if (!repo || !base || !localBase || !into) {
    throw new HttpError(400, "This session did not start from a GitHub repository.", "no_repo");
  }
  if (!(await githubLogin(session.user_id))) {
    throw new HttpError(400, "Connect your GitHub account first.", "github_needed");
  }
  const tree = await finishedTree(session);
  const branch = session.pushed_branch ?? checkBranch(suggestBranch(session));
  const db = await getDb();
  if (tree !== session.pushed_tree) {
    const files = await withMachine(session, (machine) => readFiles(machine, localBase, tree));
    if (!files.length) throw new HttpError(400, "Nothing has changed yet.", "empty");
    const sha = await pushFiles({
      userId: session.user_id,
      repo,
      branch,
      base,
      last: session.pushed_sha,
      message: input.body ? `${input.title}\n\n${input.body}` : input.title,
      files,
    });
    // Kept before the pull request is made, so a second try does not push again.
    await db
      .prepare("UPDATE code_sessions SET pushed_branch = ?, pushed_sha = ?, pushed_tree = ? WHERE id = ?")
      .bind(branch, sha, tree, session.id)
      .run();
  }
  const url =
    session.pull_url ??
    (await openPull({ userId: session.user_id, repo, branch, into, title: input.title, body: input.body }));
  await db.prepare("UPDATE code_sessions SET pull_url = ? WHERE id = ?").bind(url, session.id).run();
  return { url, branch };
}
