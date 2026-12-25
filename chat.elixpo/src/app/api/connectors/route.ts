import { cookie } from "@/lib/auth/session";
import { cleanTools } from "@/lib/connectors";
import { BLOG_SCOPES, blogsApi, blogsBase } from "@/lib/connectors/blogs";
import { McpClient, NeedsSignIn } from "@/lib/connectors/mcp";
import { discover, secureUrl, startOAuth } from "@/lib/connectors/oauth";
import { openCanvas, parseSketchConfig } from "@/lib/connectors/sketch";
import {
  type ConnectorRow,
  connectorKey,
  listConnectors,
  type RemoteTool,
  saveConnector,
} from "@/lib/connectors/store";
import { getEnv } from "@/lib/server/env";
import { HttpError, json, rateLimit, readJson, text, withUser } from "@/lib/server/http";

const view = (row: ConnectorRow) => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  address: row.kind === "sketch" ? "sketch.elixpo.com" : new URL(row.address).host,
  enabled: Boolean(row.enabled),
  tools: (JSON.parse(row.tools) as RemoteTool[]).map(({ name, annotations }) => ({
    name,
    reads: annotations?.readOnlyHint === true,
  })),
});

export const GET = withUser(async (_request, user) => {
  const env = await getEnv();
  return json({
    available: Boolean(env.CONNECTOR_ENCRYPTION_KEY || env.CLOUDINARY_CONNECTION_ENCRYPTION_KEY),
    blogsSignIn: Boolean(env.LIXBLOGS_OAUTH_CLIENT_ID),
    connectors: (await listConnectors(user.id)).map(view),
  });
});

/** Connects an app, or answers with the address where the person must sign in first. */
export const POST = withUser(async (request, user) => {
  await rateLimit(`connect:${user.id}`, 20, 600);
  const body = await readJson(request);
  const key = await connectorKey();
  const userId = user.id;
  const env = await getEnv();
  const { origin, protocol } = new URL(env.APP_URL || request.url);
  const signIn = async (
    input: Pick<Parameters<typeof startOAuth>[0], "kind" | "name" | "address" | "authorizeUrl" | "scope" | "client">,
  ) => {
    const { url, pending } = await startOAuth({ ...input, key, userId, origin });
    return json(
      { authorize: url },
      { headers: { "Set-Cookie": cookie("elixpo_connector", pending, 600, protocol === "https:") } },
    );
  };
  const token = text(body.token, "Token", 4000, false);

  if (body.kind === "blogs") {
    const address = await blogsBase();
    if (!token) {
      if (!env.LIXBLOGS_OAUTH_CLIENT_ID) throw new HttpError(400, "Paste a LixBlogs token.", "needs_token");
      const accounts = env.NEXT_PUBLIC_ELIXPO_ACCOUNTS_BASE_URL || "https://accounts.elixpo.com";
      return signIn({
        kind: "blogs",
        name: "LixBlogs",
        address,
        authorizeUrl: `${accounts}/oauth/authorize`,
        scope: BLOG_SCOPES,
        client: { tokenUrl: `${accounts}/api/auth/token`, clientId: env.LIXBLOGS_OAUTH_CLIENT_ID },
      });
    }
    await blogsApi(token, "/blogs?limit=1");
    await saveConnector({ userId, kind: "blogs", name: "LixBlogs", address, secret: { type: "token", token } });
    return json({ ok: true });
  }

  if (body.kind === "sketch") {
    const config = parseSketchConfig(text(body.config, "Configuration", 10_000));
    await saveConnector({
      userId,
      kind: "sketch",
      name: await openCanvas(config),
      address: config.workspaceId,
      secret: { type: "sketch", token: config.token, key: config.key },
    });
    return json({ ok: true });
  }

  if (body.kind !== "mcp") throw new HttpError(400, "Choose an app to connect.", "bad_request");
  const address = secureUrl(text(body.address, "Address", 2000));
  const client = new McpClient(address, token || undefined, AbortSignal.timeout(30_000));
  let name = text(body.name, "Name", 40, false);
  try {
    name ||= (await client.connect()).name || new URL(address).hostname;
    const tools = cleanTools(await client.listTools());
    if (!tools.length) throw new HttpError(400, "This server has no tools that can be used here.", "no_tools");
    const secret = token ? ({ type: "token", token } as const) : ({ type: "none" } as const);
    await saveConnector({ userId, kind: "mcp", name, address, secret, tools });
    return json({ ok: true });
  } catch (error) {
    if (error instanceof NeedsSignIn) {
      if (token) throw new HttpError(400, "The server did not accept that token.", "refused");
      name ||= new URL(address).hostname;
      return signIn({ kind: "mcp", name, address, ...(await discover(address, error.challenge, origin)) });
    }
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, `Could not connect. ${error instanceof Error ? error.message : ""}`.trim(), "refused");
  }
});
