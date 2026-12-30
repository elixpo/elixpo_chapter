import { nanoid } from "nanoid";
import { object, str, type Tool, ToolInputError } from "@/lib/agent/tools";
import { getEnv } from "@/lib/server/env";
import { blocksToMarkdown, foreignBlocks, markdownToBlocks } from "./blocks";
import { bearer, type ConnectorRow } from "./store";

export const BLOG_SCOPES = "lixblogs:blog:read lixblogs:blog:write lixblogs:blog:publish";
export const blogsBase = async () => (await getEnv()).LIXBLOGS_BASE_URL || "https://blogs.elixpo.com";

interface Blog {
  id: string;
  title: string;
  subtitle: string;
  status: "draft" | "published" | "unlisted";
  content: unknown;
  tags: string[];
  url: string;
  etag: string;
  updatedAt: number;
}

export async function blogsApi<T>(
  token: string | undefined,
  path: string,
  options: { method?: string; body?: object; etag?: string; key?: string; signal?: AbortSignal } = {},
): Promise<T> {
  const timeout = AbortSignal.timeout(20_000);
  const response = await fetch(`${await blogsBase()}/api/v1${path}`, {
    method: options.method ?? "GET",
    redirect: "manual",
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    headers: {
      Authorization: `Bearer ${token ?? ""}`,
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.etag ? { "If-Match": options.etag } : {}),
      ...(options.key ? { "Idempotency-Key": options.key } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const answer = (await response.json().catch(() => null)) as { data?: T; error?: { message?: string } } | null;
  if (response.status === 412) {
    throw new ToolInputError("Someone changed this post after it was read. Read it again, then repeat the change.");
  }
  if (!response.ok || !answer) {
    throw new ToolInputError(answer?.error?.message ?? `LixBlogs answered with HTTP ${response.status}.`);
  }
  return answer.data as T;
}

const blocksOf = (blog: Blog): any[] => {
  if (Array.isArray(blog.content)) return blog.content;
  try {
    return JSON.parse(String(blog.content)) ?? [];
  } catch {
    return [];
  }
};
const quoted = (etag: string) => (etag.startsWith('"') ? etag : `"${etag}"`);

export async function createDraft(
  token: string | undefined,
  input: { title: string; subtitle?: string; tags?: string[]; content: string },
  key: string,
  signal?: AbortSignal,
): Promise<{ id: string; editUrl: string }> {
  const { id } = await blogsApi<{ id: string }>(token, "/blogs", {
    method: "POST",
    key,
    signal,
    body: { ...input, publishedAs: "personal", content: markdownToBlocks(input.content) },
  });
  return { id, editUrl: await editUrl(id) };
}

const editUrl = async (id: string) => `${await blogsBase()}/edit/${encodeURIComponent(id)}`;
const tagsOf = (value: unknown) =>
  Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === "string").slice(0, 5) : undefined;

const TEXT = {
  title: { type: "string", maxLength: 150 },
  subtitle: { type: "string" },
  tags: { type: "array", items: { type: "string" }, maxItems: 5 },
  content: { type: "string", description: "The whole post in Markdown, without the title" },
};

export function blogTools(row: ConnectorRow): Tool[] {
  const read = async (args: Record<string, unknown>, signal: AbortSignal) =>
    blogsApi<Blog>(await bearer(row), `/blogs/${encodeURIComponent(str(args, "blog_id", 128))}`, { signal });

  return [
    {
      name: "blogs__list_posts",
      description: "List the user's LixBlogs posts and drafts, newest first.",
      parameters: object({ status: { type: "string", enum: ["all", "draft", "published", "unlisted"] } }, []),
      parallel: true,
      detail: (a) => String(a.status ?? "all"),
      async run(args, ctx) {
        const status = ["draft", "published", "unlisted"].includes(String(args.status)) ? String(args.status) : "all";
        const posts = await blogsApi<Blog[]>(await bearer(row), `/blogs?limit=25&status=${status}`, {
          signal: ctx.signal,
        });
        return {
          output: posts.length
            ? posts.map((p) => `- ${p.title || "Untitled"} (blog_id ${p.id}, ${p.status})`).join("\n")
            : "There are no posts.",
          note: `${posts.length} posts`,
        };
      },
    },
    {
      name: "blogs__read_post",
      description: "Read one LixBlogs post or draft as Markdown. Do this before revising it.",
      parameters: object({ blog_id: { type: "string" } }, ["blog_id"]),
      parallel: true,
      detail: (a) => String(a.blog_id ?? ""),
      async run(args, ctx) {
        const blog = await read(args, ctx.signal);
        return {
          output: `Title: ${blog.title}\nSubtitle: ${blog.subtitle}\nStatus: ${blog.status}\nTags: ${(blog.tags ?? []).join(", ")}\nAddress: ${blog.url}\nversion: ${blog.etag}\n\n${blocksToMarkdown(blocksOf(blog))}`,
          note: blog.title,
        };
      },
    },
    {
      name: "blogs__create_draft",
      description:
        "Save a new private draft on LixBlogs. Only when the user wants it there. It is not public until published.",
      parameters: object(TEXT, ["title", "content"]),
      parallel: false,
      detail: (a) => String(a.title ?? ""),
      asks: async (args) => ({
        title: "Save a draft on LixBlogs?",
        text: `${str(args, "title", 150)}\n\n${str(args, "content", 200_000).slice(0, 600)}`,
        action: "Save draft",
        always: true,
      }),
      async run(args, ctx) {
        const draft = await createDraft(
          await bearer(row),
          {
            title: str(args, "title", 150),
            subtitle: str(args, "subtitle", 300, false),
            tags: tagsOf(args.tags),
            content: str(args, "content", 200_000),
          },
          nanoid(),
          ctx.signal,
        );
        return {
          output: `Saved as a private draft, blog_id ${draft.id}. Edit it at ${draft.editUrl}`,
          note: "Saved as a draft",
        };
      },
    },
    {
      name: "blogs__revise_post",
      description:
        "Change a LixBlogs post. Read it first and pass its version. Send only what changes; content replaces the whole text.",
      parameters: object({ blog_id: { type: "string" }, version: { type: "string" }, ...TEXT }, ["blog_id", "version"]),
      parallel: false,
      detail: (a) => String(a.title ?? a.blog_id ?? ""),
      async asks(args, ctx) {
        const blog = await read(args, ctx.signal);
        const live = blog.status !== "draft";
        const fields = ["title", "subtitle", "tags", "content"].filter((field) => args[field] !== undefined);
        if (!fields.length) throw new ToolInputError("Say what to change: title, subtitle, tags or content.");
        const foreign = args.content === undefined ? [] : foreignBlocks(blocksOf(blog));
        if (foreign.length) {
          throw new ToolInputError(
            `Replacing the text would lose parts this tool cannot write (${foreign.join(", ")}). Give the user the new text to paste at ${await editUrl(blog.id)}.`,
          );
        }
        return {
          title: live ? "Change a public post?" : "Change this draft?",
          text: `${blog.title || "Untitled"}\nChanges: ${fields.join(", ")}${live ? "\nReaders see the change at once." : ""}${args.content === undefined ? "" : `\n\n${String(args.content).slice(0, 600)}`}`,
          action: "Save changes",
          always: !live,
        };
      },
      async run(args, ctx) {
        const has = (key: string) => args[key] !== undefined;
        const body = {
          ...(has("title") ? { title: str(args, "title", 150) } : {}),
          ...(has("subtitle") ? { subtitle: str(args, "subtitle", 300, false) } : {}),
          ...(has("tags") ? { tags: tagsOf(args.tags) } : {}),
          ...(has("content") ? { content: markdownToBlocks(str(args, "content", 200_000)) } : {}),
        };
        const id = str(args, "blog_id", 128);
        const blog = await blogsApi<Blog>(await bearer(row), `/blogs/${encodeURIComponent(id)}`, {
          method: "PATCH",
          etag: quoted(str(args, "version", 200)),
          body,
          signal: ctx.signal,
        });
        return { output: `Saved. The new version is ${blog.etag}.`, note: "Saved" };
      },
    },
    {
      name: "blogs__publish_post",
      description: "Make a LixBlogs draft public. Only when the user asks to publish.",
      parameters: object({ blog_id: { type: "string" } }, ["blog_id"]),
      parallel: false,
      detail: (a) => String(a.blog_id ?? ""),
      async asks(args, ctx) {
        const blog = await read(args, ctx.signal);
        // What is published is what the person was shown.
        args.version = blog.etag;
        return {
          title: "Publish this post?",
          text: `${blog.title || "Untitled"}\nAnyone can read it once it is published.\n\n${blocksToMarkdown(blocksOf(blog)).slice(0, 600)}`,
          action: "Publish",
          always: false,
        };
      },
      async run(args, ctx) {
        const id = str(args, "blog_id", 128);
        const { url } = await blogsApi<{ url: string }>(await bearer(row), `/blogs/${encodeURIComponent(id)}/publish`, {
          method: "POST",
          key: nanoid(),
          etag: quoted(str(args, "version", 200)),
          body: { status: "published" },
          signal: ctx.signal,
        });
        return { output: `Published at ${url}`, note: "Published" };
      },
    },
  ];
}
