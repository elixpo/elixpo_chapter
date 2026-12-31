"use client";

import {
  ArrowUp,
  Bug,
  FileArchive,
  FilePlus2,
  FlaskConical,
  FolderGit2,
  GitPullRequest,
  LoaderCircle,
  Lock,
  Map as MapIcon,
  MoreHorizontal,
  SquareTerminal,
  Trash2,
  Unplug,
  Upload,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAccount } from "@/components/app/app-shell";
import { useModelChoice } from "@/components/chat/model-picker";
import { confirm } from "@/components/ui/confirm";
import { Menu, MenuItem, Select } from "@/components/ui/menu";
import { ApiError, api, message } from "@/lib/client";
import type { Repo } from "@/lib/code/github";
import type { SessionView } from "@/lib/code/sessions";
import { CodeModel, Counts, GithubConnect, StatusTag, totals } from "./parts";

type Source = "github" | "zip" | "empty";

const SOURCES: { id: Source; name: string; icon: typeof FolderGit2 }[] = [
  { id: "github", name: "GitHub", icon: FolderGit2 },
  { id: "zip", name: "Zip file", icon: FileArchive },
  { id: "empty", name: "Empty", icon: FilePlus2 },
];

const TASKS: { icon: typeof Bug; title: string; note: string; text: string; source: Source }[] = [
  {
    icon: MapIcon,
    title: "Explain a project",
    note: "What each part does and how to run it",
    text: "Explain how this project is put together: what each part does, how to run it, and where to start reading. Do not change anything.",
    source: "github",
  },
  {
    icon: Bug,
    title: "Find and fix a bug",
    note: "With a test that would have caught it",
    text: "Look for a real bug in this project. Fix it, add a test that would have caught it, and explain what was wrong.",
    source: "github",
  },
  {
    icon: FlaskConical,
    title: "Add missing tests",
    note: "Where the project needs them most",
    text: "Find the part of this project that needs tests most. Write them in the style of the tests already here and run them.",
    source: "github",
  },
  {
    icon: SquareTerminal,
    title: "Start something new",
    note: "A small tool in an empty folder",
    text: "Write a small command line tool in Python that finds duplicate files in a folder. Add a README and tests, and run them.",
    source: "empty",
  },
];

const ago = (time: number) => {
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return new Date(time).toLocaleDateString();
};

export function CodeHome() {
  const account = useAccount();
  const [sessions, setSessions] = useState<SessionView[] | null>(null);
  const [failed, setFailed] = useState("");

  const load = useCallback(
    () =>
      api<{ sessions: SessionView[] }>("/api/code")
        .then((data) => {
          setSessions(data.sessions);
          setFailed("");
        })
        .catch((error) => setFailed(message(error))),
    [],
  );
  useEffect(() => {
    load();
    const look = () => document.visibilityState === "visible" && load();
    const timer = setInterval(look, 15_000);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [load]);

  const remove = async (session: SessionView) => {
    const yes = await confirm({
      title: "Delete this session?",
      text: `“${session.title}”, its sandbox and any changes you have not pushed or downloaded will be gone for good.`,
      action: "Delete",
      danger: true,
    });
    if (!yes) return;
    try {
      await api(`/api/code/${session.id}`, { method: "DELETE" });
      setSessions((all) => all?.filter((item) => item.id !== session.id) ?? null);
    } catch (error) {
      toast.error(message(error));
    }
  };

  return (
    <div className="app-page code-home">
      <header className="toolbar">
        <div>
          <h1>Code</h1>
          <p>Crumb works on your project in a sandbox of its own. You see every change before it goes anywhere.</p>
        </div>
      </header>
      {account && !account.code ? <p className="empty">Code sessions are not switched on here yet.</p> : <StartForm />}
      {failed && !sessions && (
        <div className="notice" role="alert">
          <span>{failed}</span>
          <button type="button" className="btn btn-small" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {sessions && sessions.length > 0 && (
        <>
          <div className="toolbar section-title">
            <h2>Sessions</h2>
          </div>
          <ul className="code-list">
            {sessions.map((session) => (
              <li key={session.id}>
                <Link href={`/code/${session.id}`}>
                  <strong>{session.title}</strong>
                  <span className="code-facts">
                    <StatusTag status={session.status} />
                    <span>
                      {session.private && <Lock size={12} aria-label="Private" />}
                      {session.repo ?? (session.source === "zip" ? "From a zip file" : "New project")}
                    </span>
                    {session.files.length > 0 && <Counts {...totals(session.files)} />}
                    {session.pullUrl && (
                      <span>
                        <GitPullRequest size={13} /> Pull request open
                      </span>
                    )}
                    <span>{ago(session.updatedAt)}</span>
                  </span>
                </Link>
                <Menu
                  className="icon-btn"
                  align="end"
                  label={`Options for ${session.title}`}
                  trigger={<MoreHorizontal size={17} />}
                >
                  <MenuItem danger icon={<Trash2 size={16} />} onSelect={() => remove(session)}>
                    Delete
                  </MenuItem>
                </Menu>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function StartForm() {
  const router = useRouter();
  const [choice, changeChoice] = useModelChoice();
  const [text, setText] = useState("");
  const [source, setSource] = useState<Source>("github");
  const [repo, setRepo] = useState("");
  const [zip, setZip] = useState<File | null>(null);
  const [github, setGithub] = useState<{ login: string | null; repos: Repo[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string; code: string } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const connect = useRef<HTMLDialogElement>(null);

  const loadGithub = useCallback(async () => {
    try {
      setGithub(await api("/api/code/github?repos=1"));
    } catch (error) {
      setGithub({ login: null, repos: [] });
      if (error instanceof ApiError && error.code === "github_reconnect") toast.error(error.message);
    }
  }, []);
  useEffect(() => {
    loadGithub();
  }, [loadGithub]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text
  useEffect(() => {
    const element = area.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);

  const ready = text.trim() && !busy && (source === "empty" || (source === "zip" ? zip : repo.trim()));
  const start = async () => {
    if (!ready) return;
    setBusy(true);
    setProblem(null);
    try {
      const base = { text: text.trim(), pack: choice.pack, model: choice.model };
      let body: FormData | Record<string, string> = source === "github" ? { ...base, repo } : base;
      if (source === "zip" && zip) {
        body = new FormData();
        for (const [key, value] of Object.entries(base)) body.set(key, value);
        body.set("file", zip);
      }
      const { id } = await api<{ id: string }>("/api/code", { body });
      router.push(`/code/${id}`);
    } catch (error) {
      setProblem({ message: message(error), code: (error as { code?: string }).code ?? "" });
      setBusy(false);
    }
  };

  return (
    <>
      <form
        className="composer code-start"
        onSubmit={(event) => {
          event.preventDefault();
          start();
        }}
      >
        <textarea
          ref={area}
          rows={2}
          maxLength={20_000}
          aria-label="What should Crumb do?"
          placeholder="What should Crumb do?"
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              start();
            }
          }}
        />
        <div className="code-source">
          <div className="segmented" role="group" aria-label="Where the project comes from">
            {SOURCES.map(({ id, name, icon: Icon }) => (
              <button type="button" key={id} aria-pressed={source === id} onClick={() => setSource(id)}>
                <Icon size={14} /> {name}
              </button>
            ))}
          </div>
          {source === "github" ? (
            <>
              <input
                className="input"
                aria-label="Repository"
                placeholder="owner/name or a github.com address"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={repo}
                onChange={(event) => setRepo(event.target.value)}
              />
              {github?.login ? (
                <>
                  {github.repos.length > 0 && (
                    <Select
                      label="Your repositories"
                      value=""
                      align="end"
                      onChange={setRepo}
                      options={github.repos.map((item) => ({
                        value: item.name,
                        label: item.name,
                        note: item.private ? "Private" : item.description || undefined,
                      }))}
                    />
                  )}
                  <Menu className="icon-btn" align="end" label="GitHub account" trigger={<MoreHorizontal size={17} />}>
                    <MenuItem
                      icon={<Unplug size={16} />}
                      note={`Connected as ${github.login}`}
                      onSelect={async () => {
                        try {
                          await api("/api/code/github", { method: "DELETE" });
                          setGithub({ login: null, repos: [] });
                          toast.success("GitHub is disconnected");
                        } catch (error) {
                          toast.error(message(error));
                        }
                      }}
                    >
                      Disconnect GitHub
                    </MenuItem>
                  </Menu>
                </>
              ) : (
                github && (
                  <button type="button" className="btn btn-small" onClick={() => connect.current?.showModal()}>
                    <Lock size={14} /> Use a private one
                  </button>
                )
              )}
            </>
          ) : source === "zip" ? (
            <button type="button" className="btn btn-small" onClick={() => picker.current?.click()}>
              <Upload size={14} /> {zip ? zip.name : "Choose a zip file, up to 25 MB"}
            </button>
          ) : (
            <span className="muted code-small">Crumb starts in an empty folder.</span>
          )}
          <input
            ref={picker}
            type="file"
            accept=".zip,application/zip"
            hidden
            onChange={(event) => {
              setZip(event.target.files?.[0] ?? null);
              event.target.value = "";
            }}
          />
        </div>
        <div className="composer-bar">
          <span className="muted code-small code-note">
            Crumb edits files and runs commands in the sandbox without asking.
          </span>
          <div>
            <CodeModel choice={choice} onChange={changeChoice} />
            <button type="submit" className="send" aria-label="Start" title="Start" disabled={!ready}>
              {busy ? <LoaderCircle className="spin" size={18} /> : <ArrowUp size={19} />}
            </button>
          </div>
        </div>
      </form>
      {problem && (
        <div className="notice code-problem" role="alert">
          <span>{problem.message}</span>
          {problem.code === "out_of_credits" ? (
            <Link className="btn btn-small" href="/settings?section=plan">
              Get more credits
            </Link>
          ) : problem.code === "upgrade_required" ? (
            <Link className="btn btn-small" href="/pricing">
              See plans
            </Link>
          ) : null}
        </div>
      )}
      <div className="starters code-tasks">
        {TASKS.map(({ icon: Icon, title, note, text: task, source: from }) => (
          <button
            type="button"
            key={title}
            onClick={() => {
              setText(task);
              if (from === "empty") setSource("empty");
              else if (source === "empty") setSource("github");
              area.current?.focus();
            }}
          >
            <Icon size={18} />
            <span>
              {title}
              <small>{note}</small>
            </span>
          </button>
        ))}
      </div>
      <dialog ref={connect} aria-label="Connect GitHub">
        <div className="dialog-body">
          <h2>Connect GitHub</h2>
          <GithubConnect
            onCancel={() => connect.current?.close()}
            onDone={() => {
              connect.current?.close();
              loadGithub();
            }}
          />
        </div>
      </dialog>
    </>
  );
}
