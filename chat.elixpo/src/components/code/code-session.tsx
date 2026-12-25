"use client";

import {
  ArrowUp,
  Download,
  FileArchive,
  FileDiff,
  GitPullRequest,
  LoaderCircle,
  MoreHorizontal,
  Square,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CopyButton } from "@/components/chat/markdown";
import { Message } from "@/components/chat/message";
import { type ModelChoice, useModelChoice } from "@/components/chat/model-picker";
import { confirm } from "@/components/ui/confirm";
import { EditableName } from "@/components/ui/editable-name";
import { Menu, MenuItem, MenuLine } from "@/components/ui/menu";
import { type Part, partsToText } from "@/lib/agent/events";
import type { MessageView } from "@/lib/chat/db";
import { api, failure, message } from "@/lib/client";
import type { SessionView, TurnView } from "@/lib/code/sessions";
import { ChangesPanel } from "./changes-panel";
import { CodeModel, GithubConnect, StatusTag } from "./parts";
import { useCode } from "./use-code";

const duration = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
};
const credits = (n: number) => `${n.toLocaleString()} ${n === 1 ? "credit" : "credits"}`;

/** The time and credits of a turn, counting while it runs. */
function Meter({ turn }: { turn: TurnView }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (turn.done) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [turn.done]);
  return (
    <span className="code-meter">
      {duration((turn.finishedAt ?? now) - turn.startedAt)}
      {turn.credits > 0 && `, ${credits(turn.credits)}`}
    </span>
  );
}

const asMessage = (turn: TurnView, role: "user" | "assistant", parts: Part[]): MessageView => ({
  id: `${turn.id}-${role}`,
  role,
  parts,
  model: turn.model,
  status: turn.finish === "cancelled" ? "cancelled" : "complete",
  rating: null,
  createdAt: turn.startedAt,
});

function Turn({ turn, progress, last }: { turn: TurnView; progress: string; last: boolean }) {
  const text = partsToText(turn.parts);
  return (
    <>
      <Message
        message={asMessage(turn, "user", [{ type: "text", text: turn.request }])}
        readOnly
        onOpenArtifact={() => {}}
      />
      <Message
        message={asMessage(turn, "assistant", turn.parts)}
        live={!turn.done}
        progress={progress}
        readOnly
        onOpenArtifact={() => {}}
      />
      {turn.done && (
        <div className="code-foot">
          {turn.error && (
            <div className="notice" role={last ? "alert" : undefined}>
              <span>{turn.error}</span>
              {turn.code === "out_of_credits" && (
                <Link className="btn btn-small" href="/settings?section=plan">
                  Get more credits
                </Link>
              )}
            </div>
          )}
          {text && <CopyButton text={text} />}
          <Meter turn={turn} />
        </div>
      )}
    </>
  );
}

function FollowUp({
  running,
  choice,
  onChoice,
  onSend,
  onStop,
}: {
  running: boolean;
  choice: ModelChoice;
  onChoice: (change: Partial<ModelChoice>) => void;
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text
  useEffect(() => {
    const element = area.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);
  const submit = async () => {
    if (!text.trim() || running || busy) return;
    setBusy(true);
    if (await onSend(text.trim())) setText("");
    setBusy(false);
  };
  return (
    <div className="composer-wrap">
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <textarea
          ref={area}
          rows={1}
          maxLength={20_000}
          aria-label="Next request"
          placeholder={running ? "Write the next request while Crumb works" : "Ask for a change or a follow-up"}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <div className="composer-bar">
          <div />
          <div>
            <CodeModel choice={choice} onChange={onChoice} />
            {running ? (
              <button type="button" className="send" aria-label="Stop" title="Stop" onClick={onStop}>
                <Square size={15} fill="currentColor" />
              </button>
            ) : (
              <button type="submit" className="send" aria-label="Send" title="Send" disabled={!text.trim() || busy}>
                {busy ? <LoaderCircle className="spin" size={18} /> : <ArrowUp size={19} />}
              </button>
            )}
          </div>
        </div>
      </form>
      <p className="composer-note">Crumb can make mistakes. Read the changes before you use them.</p>
    </div>
  );
}

/** Asks for a title and description, says what will happen, and opens the pull request. */
function PullDialog({
  session,
  summary,
  onClose,
  onDone,
}: {
  session: SessionView;
  summary: string;
  onClose: () => void;
  onDone: (url: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [login, setLogin] = useState<string | null | undefined>();
  const [title, setTitle] = useState(session.title.replace(/\.\.\.$/, ""));
  const [description, setDescription] = useState(summary);
  const [busy, setBusy] = useState(false);
  const again = Boolean(session.pullUrl);
  const files = `${session.files.length} ${session.files.length === 1 ? "file" : "files"}`;

  useEffect(() => {
    dialog.current?.showModal();
    api<{ login: string | null }>("/api/code/github")
      .then((data) => setLogin(data.login))
      .catch((error) => toast.error(message(error)));
  }, []);

  const name = again ? "Update pull request" : "Create pull request";
  return (
    <dialog ref={dialog} aria-label={name} onClose={onClose}>
      <div className="dialog-body">
        <div className="toolbar code-dialog-head">
          <h2>{login === null ? "Connect GitHub" : name}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={() => dialog.current?.close()}>
            <X size={18} />
          </button>
        </div>
        {login === undefined ? (
          <p className="working" role="status">
            <LoaderCircle className="spin" size={16} /> Loading
          </p>
        ) : login === null ? (
          <GithubConnect onDone={setLogin} onCancel={() => dialog.current?.close()} />
        ) : (
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              setBusy(true);
              try {
                const { url } = await api<{ url: string }>(`/api/code/${session.id}/pull`, {
                  body: { title, description: again ? "" : description },
                });
                onDone(url);
                dialog.current?.close();
              } catch (error) {
                toast.error(message(error));
                setBusy(false);
              }
            }}
          >
            <label className="field">
              <span>{again ? "What changed since" : "Title"}</span>
              <input
                className="input"
                required
                maxLength={200}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            {!again && (
              <label className="field">
                <span>Description</span>
                <textarea
                  className="input"
                  rows={7}
                  maxLength={20_000}
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </label>
            )}
            <p className="muted code-small">
              {again
                ? `As ${login}, this adds a commit to ${session.pushedBranch} in ${session.repo}.`
                : `As ${login}, this puts ${files} on a new branch in ${session.repo} and asks to merge it into ${session.branch}.`}
            </p>
            <div className="dialog-actions">
              <button type="button" className="btn" onClick={() => dialog.current?.close()}>
                Cancel
              </button>
              <button type="submit" className="btn btn-dark" disabled={busy || !title.trim()}>
                {busy && <LoaderCircle className="spin" size={15} />} {name}
              </button>
            </div>
          </form>
        )}
      </div>
    </dialog>
  );
}

const INSTALL =
  "curl --proto '=https' --tlsv1.2 -LsSf https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh | sh";

/** The commands that bring the work of a session to the person's own computer. */
function commands(session: SessionView): string {
  const [, name] = (session.repo ?? "").split("/");
  // Text from a repository must not become part of a command.
  const quote = (value: string) => (/^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`);
  if (session.repo && session.pushedBranch && !session.ahead) {
    return `git clone https://github.com/${session.repo}.git\ncd ${quote(name)}\ngit checkout ${quote(session.pushedBranch)}\ncrumb`;
  }
  if (session.repo && session.baseSha) {
    const lines = [`git clone https://github.com/${session.repo}.git`, `cd ${quote(name)}`];
    if (session.files.length) {
      lines.push(`git checkout -b crumb-session ${session.baseSha}`, "git apply --index ~/Downloads/changes.patch");
    }
    return [...lines, "crumb"].join("\n");
  }
  return "unzip ~/Downloads/project.zip -d project\ncd project\ncrumb";
}

function Commands({ label, text }: { label: string; text: string }) {
  return (
    <div className="code-block">
      <div>
        <span className="meta">{label}</span>
        <CopyButton text={text} label={`Copy: ${label}`} />
      </div>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a long line is scrolled with the keyboard */}
      <pre tabIndex={0}>{text}</pre>
    </div>
  );
}

/** Saves an answer under a name the commands above can rely on. */
async function save(path: string, method: "GET" | "POST", name: string) {
  const response = await fetch(path, { method });
  if (!response.ok) throw await failure(response);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function CodeSession({ id }: { id: string }) {
  const router = useRouter();
  const code = useCode(id);
  const { session, turns } = code;
  const [choice, changeChoice] = useModelChoice();
  const [panel, setPanel] = useState(false);
  const [pulling, setPulling] = useState(false);
  const terminal = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const top = useRef(0);

  const loaded = session !== null;
  useEffect(() => {
    const element = scroller.current;
    if (!loaded || !element?.firstElementChild) return;
    const observer = new ResizeObserver(() => {
      if (following.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element.firstElementChild);
    observer.observe(element);
    return () => observer.disconnect();
  }, [loaded]);

  // Shows the changes beside the talk once there are some, where there is room for both.
  const changed = (session?.files.length ?? 0) > 0;
  useEffect(() => {
    if (changed && window.matchMedia("(min-width: 1051px)").matches) setPanel(true);
  }, [changed]);

  if (!session) {
    return (
      <div className="app-page">
        {code.error ? (
          <div className="empty">
            <p>{code.error.message}</p>
            <Link className="btn" href="/code">
              All sessions
            </Link>
          </div>
        ) : (
          <p className="working" role="status">
            <LoaderCircle className="spin" size={16} /> Opening the session
          </p>
        )}
      </div>
    );
  }

  const running = session.status === "starting" || session.status === "working";
  const last = turns[turns.length - 1];
  const download = async (kind: "patch" | "zip") => {
    const waiting = toast.loading(kind === "zip" ? "Packing the project" : "Getting the patch");
    try {
      if (kind === "zip") await save(`/api/code/${id}/download`, "POST", "project.zip");
      else await save(`/api/code/${id}/download`, "GET", "changes.patch");
      toast.dismiss(waiting);
    } catch (error) {
      toast.error(message(error), { id: waiting });
    }
  };
  const remove = async () => {
    const yes = await confirm({
      title: "Delete this session?",
      text: "Its sandbox and any changes you have not pushed or downloaded will be gone for good.",
      action: "Delete",
      danger: true,
    });
    if (!yes) return;
    try {
      await api(`/api/code/${id}`, { method: "DELETE" });
      router.push("/code");
    } catch (error) {
      toast.error(message(error));
    }
  };
  const canZip = session.status === "waiting" || session.status === "asleep";
  const canPull = session.source === "github" && session.ahead && canZip;
  const needsPatch = session.source === "github" && session.ahead;

  return (
    <div className="chat code-session" data-panel={panel}>
      <div className="chat-col">
        <header className="chat-head">
          <div className="code-head">
            <h1>
              <EditableName
                value={session.title}
                label="Rename session"
                onSave={async (title) => {
                  try {
                    const { session: next } = await api<{ session: SessionView }>(`/api/code/${id}`, {
                      method: "PATCH",
                      body: { title },
                    });
                    code.setSession(next);
                  } catch (error) {
                    toast.error(message(error));
                  }
                }}
              />
            </h1>
            <p className="code-facts">
              <StatusTag status={session.status} />
              <span className="code-place">
                {session.repo ?? (session.source === "zip" ? "From a zip file" : "New project")}
                {session.branch && ` (${session.branch})`}
              </span>
              {running && last ? <Meter turn={last} /> : <span>{credits(session.credits)}</span>}
            </p>
          </div>
          <div className="code-actions">
            {changed && (
              <button
                type="button"
                className="btn btn-small"
                aria-pressed={panel}
                aria-label={`Changes, ${session.files.length}`}
                onClick={() => setPanel(!panel)}
              >
                <FileDiff size={14} /> <span>Changes</span> {session.files.length}
              </button>
            )}
            {canPull ? (
              <button
                type="button"
                className="btn btn-dark btn-small"
                aria-label={session.pullUrl ? "Update pull request" : "Create pull request"}
                onClick={() => setPulling(true)}
              >
                <GitPullRequest size={14} />{" "}
                <span>{session.pullUrl ? "Update pull request" : "Create pull request"}</span>
              </button>
            ) : (
              session.pullUrl && (
                <a
                  className="btn btn-small"
                  href={session.pullUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  aria-label="Open pull request"
                >
                  <GitPullRequest size={14} /> <span>Open pull request</span>
                </a>
              )
            )}
            <Menu className="icon-btn" align="end" label="Session options" trigger={<MoreHorizontal size={18} />}>
              {session.pullUrl && canPull && (
                <MenuItem icon={<GitPullRequest size={16} />} href={session.pullUrl}>
                  Open pull request
                </MenuItem>
              )}
              {changed && (
                <MenuItem
                  icon={<Download size={16} />}
                  note="Only the changes, for git apply"
                  onSelect={() => download("patch")}
                >
                  Download patch
                </MenuItem>
              )}
              {canZip && (
                <MenuItem icon={<FileArchive size={16} />} note="All files" onSelect={() => download("zip")}>
                  Download project
                </MenuItem>
              )}
              <MenuItem icon={<SquareTerminal size={16} />} onSelect={() => terminal.current?.showModal()}>
                Continue in your terminal
              </MenuItem>
              <MenuLine />
              <MenuItem danger icon={<Trash2 size={16} />} onSelect={remove}>
                Delete session
              </MenuItem>
            </Menu>
          </div>
        </header>
        <div
          className="chat-scroll"
          ref={scroller}
          onScroll={(event) => {
            const el = event.currentTarget;
            if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) following.current = true;
            else if (el.scrollTop < top.current) following.current = false;
            top.current = el.scrollTop;
          }}
        >
          <div className="thread">
            {turns.map((turn, index) => (
              <Turn
                key={turn.id}
                turn={turn}
                last={index === turns.length - 1}
                progress={turn.done ? "" : code.progress}
              />
            ))}
            {code.error && (
              <div className="notice" role="alert">
                <span>{code.error.message}</span>
                {code.error.code === "out_of_credits" ? (
                  <Link className="btn btn-small" href="/settings?section=plan">
                    Get more credits
                  </Link>
                ) : code.error.code === "upgrade_required" ? (
                  <Link className="btn btn-small" href="/pricing">
                    See plans
                  </Link>
                ) : null}
              </div>
            )}
          </div>
        </div>
        {session.status === "ended" ? (
          <div className="composer-wrap">
            <div className="notice code-ended">
              <span>This session has ended because its sandbox is gone. Its changes can still be downloaded.</span>
              <Link className="btn btn-small" href="/code">
                Start another
              </Link>
            </div>
          </div>
        ) : (
          <FollowUp
            running={running}
            choice={choice}
            onChoice={changeChoice}
            onStop={code.stop}
            onSend={(text) => {
              following.current = true;
              return code.send(text, { pack: choice.pack, model: choice.model });
            }}
          />
        )}
      </div>
      {panel && <ChangesPanel session={session} onClose={() => setPanel(false)} />}
      {pulling && (
        <PullDialog
          session={session}
          summary={last ? partsToText(last.parts).slice(-4000) : ""}
          onClose={() => setPulling(false)}
          onDone={(url) => {
            code.load().catch(() => {});
            toast.success(session.pullUrl ? "The pull request is updated" : "The pull request is open", {
              action: { label: "Open", onClick: () => window.open(url, "_blank", "noopener") },
              duration: 10_000,
            });
          }}
        />
      )}
      <dialog ref={terminal} aria-label="Continue in your terminal" className="code-terminal">
        <div className="dialog-body">
          <div className="toolbar code-dialog-head">
            <h2>Continue in your terminal</h2>
            <button type="button" className="icon-btn" aria-label="Close" onClick={() => terminal.current?.close()}>
              <X size={18} />
            </button>
          </div>
          <p className="muted">
            Crumb also runs on your own computer, on Linux and macOS. The files come with you. The conversation stays
            here.
          </p>
          <Commands label="1. Install Crumb, once" text={INSTALL} />
          {(needsPatch || session.source !== "github") && (
            <p>
              <button
                type="button"
                className="btn btn-small"
                disabled={needsPatch ? !changed : !canZip}
                onClick={() => download(needsPatch ? "patch" : "zip")}
              >
                <Download size={14} /> {needsPatch ? "Download changes.patch" : "Download project.zip"}
              </button>
            </p>
          )}
          <Commands label="2. Get the code and start" text={commands(session)} />
        </div>
      </dialog>
    </div>
  );
}
