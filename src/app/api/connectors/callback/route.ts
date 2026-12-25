import { cookie, readCookie } from "@/lib/auth/session";
import { cleanTools } from "@/lib/connectors";
import { McpClient } from "@/lib/connectors/mcp";
import { finishOAuth } from "@/lib/connectors/oauth";
import { connectorKey, saveConnector } from "@/lib/connectors/store";
import { getEnv } from "@/lib/server/env";
import { withUser } from "@/lib/server/http";

export const GET = withUser(async (request, user) => {
  const { origin, protocol } = new URL((await getEnv()).APP_URL || request.url);
  const query = new URL(request.url).searchParams;
  const done = (result: string) =>
    new Response(null, {
      status: 302,
      headers: {
        Location: `${origin}/settings?connector=${result}`,
        "Set-Cookie": cookie("elixpo_connector", "", 0, protocol === "https:"),
      },
    });
  if (query.get("error") === "access_denied") return done("denied");
  const pending = readCookie(request.headers.get("cookie"), "elixpo_connector");
  const code = query.get("code");
  if (!pending || !code) return done("expired");
  try {
    const { kind, name, address, secret } = await finishOAuth({
      key: await connectorKey(),
      userId: user.id,
      pending,
      code,
      state: query.get("state") ?? "",
    });
    let tools: ReturnType<typeof cleanTools> = [];
    if (kind === "mcp") {
      const client = new McpClient(address, secret.access, AbortSignal.timeout(30_000));
      await client.connect();
      tools = cleanTools(await client.listTools());
    }
    await saveConnector({ userId: user.id, kind, name, address, secret, tools });
    return done("connected");
  } catch (error) {
    console.error("Connecting an app failed", error);
    return done("failed");
  }
});
