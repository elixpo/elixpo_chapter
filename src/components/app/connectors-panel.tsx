"use client";

import { Brush, ChevronDown, ExternalLink, NotebookPen, Plug } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { confirm } from "@/components/ui/confirm";
import { ApiError, api, message } from "@/lib/client";

interface Connector {
  id: string;
  kind: "blogs" | "sketch" | "mcp";
  name: string;
  address: string;
  enabled: boolean;
  tools: { name: string; reads: boolean }[];
}
interface Status {
  available: boolean;
  blogsSignIn: boolean;
  connectors: Connector[];
}

const RESULTS: Record<string, string> = {
  denied: "You chose not to connect it.",
  expired: "That took too long. Try again.",
  failed: "The app could not be connected. Try again.",
};
const ICONS = { blogs: NotebookPen, sketch: Brush, mcp: Plug };

export function ConnectorsPanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsToken, setNeedsToken] = useState(false);
  const load = useCallback(
    () =>
      api<Status>("/api/connectors")
        .then(setStatus)
        .catch((error) => toast.error(message(error))),
    [],
  );
  useEffect(() => {
    load();
    const result = new URLSearchParams(window.location.search).get("connector");
    if (!result) return;
    window.history.replaceState(null, "", "/settings?section=connectors");
    if (result === "connected") toast.success("Connected. Ask for it in any chat.");
    else toast.error(RESULTS[result] ?? RESULTS.failed);
  }, [load]);
  if (!status) return null;

  const connect = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const { authorize } = await api<{ authorize?: string }>("/api/connectors", { body });
      if (authorize) {
        window.location.href = authorize;
        return;
      }
      toast.success("Connected. Ask for it in any chat.");
      setNeedsToken(false);
      await load();
    } catch (error) {
      if (error instanceof ApiError && error.code === "needs_token") setNeedsToken(true);
      toast.error(message(error));
    }
    setBusy(false);
  };
  const submit = (kind: string) => (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    connect({ kind, ...Object.fromEntries(new FormData(event.currentTarget)) });
  };
  const change = (id: string, method: "PATCH" | "DELETE", body?: object) =>
    api(`/api/connectors/${id}`, { method, body })
      .then(load)
      .catch((error) => toast.error(message(error)));

  const blogs = status.connectors.some((c) => c.kind === "blogs");
  return (
    <>
      <section className="panel">
        <h2>Connected apps</h2>
        <p className="muted">
          Chat can read from these apps when you ask. Before it changes anything there, it shows you what and waits for
          your answer.
        </p>
        {status.connectors.map((connector) => {
          const Icon = ICONS[connector.kind];
          return (
            <div className="connector" key={connector.id}>
              <label className="switch-row">
                <span className="connector-name">
                  <Icon size={20} />
                  <span>
                    <strong>{connector.name}</strong>
                    <p>{connector.address}</p>
                  </span>
                </span>
                <input
                  type="checkbox"
                  aria-label={`Use ${connector.name}`}
                  checked={connector.enabled}
                  onChange={(event) => change(connector.id, "PATCH", { enabled: event.target.checked })}
                />
              </label>
              <div className="connector-foot">
                {connector.tools.length > 0 && (
                  <details>
                    <summary>
                      {connector.tools.length} tools <ChevronDown size={14} />
                    </summary>
                    <ul>
                      {connector.tools.map((tool) => (
                        <li key={tool.name}>
                          {tool.name.replace(/[_.-]+/g, " ")} <small>{tool.reads ? "reads" : "asks first"}</small>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                <button
                  type="button"
                  className="btn btn-small btn-danger"
                  onClick={async () => {
                    const yes = await confirm({
                      title: `Disconnect ${connector.name}?`,
                      text: "Chat forgets its key at once. To cancel the key itself, remove it in that app too.",
                      action: "Disconnect",
                      danger: true,
                    });
                    if (yes) change(connector.id, "DELETE");
                  }}
                >
                  Disconnect
                </button>
              </div>
            </div>
          );
        })}
        {!status.connectors.length && status.available && <p>Nothing is connected yet. Pick one below.</p>}
        {!status.available && <p role="status">Connecting apps is not switched on yet.</p>}
      </section>

      {status.available && (
        <div className="connector-grid">
          {!blogs && (
            <Card
              icon={<NotebookPen size={20} />}
              name="LixBlogs"
              text="Draft, revise and publish posts from a chat. Turn any document into a draft."
            >
              {status.blogsSignIn ? (
                <button
                  type="button"
                  className="btn btn-dark"
                  disabled={busy}
                  onClick={() => connect({ kind: "blogs" })}
                >
                  Connect LixBlogs
                </button>
              ) : (
                <form onSubmit={submit("blogs")}>
                  <label className="field">
                    <span>Access token</span>
                    <input className="input" name="token" type="password" required autoComplete="off" />
                  </label>
                  <p className="muted">
                    Make one in{" "}
                    <a href="https://blogs.elixpo.com/settings" target="_blank" rel="noreferrer">
                      LixBlogs settings <ExternalLink size={12} />
                    </a>{" "}
                    under API. Allow it to read, write and publish blogs.
                  </p>
                  <button type="submit" className="btn btn-dark" disabled={busy}>
                    Connect LixBlogs
                  </button>
                </form>
              )}
            </Card>
          )}
          <Card
            icon={<Brush size={20} />}
            name="LixSketch"
            text="Draw diagrams on a canvas you choose. Each canvas is connected on its own."
          >
            <form onSubmit={submit("sketch")}>
              <label className="field">
                <span>Canvas configuration</span>
                <textarea className="input" name="config" rows={3} required spellCheck={false} />
              </label>
              <p className="muted">
                In your{" "}
                <a href="https://sketch.elixpo.com/profile" target="_blank" rel="noreferrer">
                  LixSketch profile <ExternalLink size={12} />
                </a>
                , create agent access for a canvas and paste what it shows. It includes the key that opens this one
                canvas, so Elixpo Chat can read it.
              </p>
              <button type="submit" className="btn btn-dark" disabled={busy}>
                Connect canvas
              </button>
            </form>
          </Card>
          <Card
            icon={<Plug size={20} />}
            name="Another app"
            text="Any service with a remote MCP server. Connect only servers you trust."
          >
            <form onSubmit={submit("mcp")}>
              <label className="field">
                <span>Server address</span>
                <input className="input" name="address" type="url" required placeholder="https://example.com/mcp" />
              </label>
              {needsToken && (
                <label className="field">
                  <span>Access token</span>
                  <input className="input" name="token" type="password" autoComplete="off" />
                </label>
              )}
              <p className="muted">If it needs a sign-in, you go there next. </p>
              <button type="submit" className="btn btn-dark" disabled={busy}>
                Connect
              </button>
              {!needsToken && (
                <button type="button" className="btn" onClick={() => setNeedsToken(true)}>
                  I have a token
                </button>
              )}
            </form>
          </Card>
        </div>
      )}
    </>
  );
}

function Card({ icon, name, text, children }: { icon: ReactNode; name: string; text: string; children: ReactNode }) {
  return (
    <section className="panel connector-card">
      <h2>
        {icon} {name}
      </h2>
      <p className="muted">{text}</p>
      {children}
    </section>
  );
}
