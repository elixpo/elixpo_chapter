"use client";

import { BookMarked, ChevronDown, Download, FileUp, GitBranch, PencilLine, Plus, Search, Trash2 } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CopyButton } from "@/components/chat/markdown";
import { confirm } from "@/components/ui/confirm";
import { Dialog } from "@/components/ui/dialog";
import { Menu, MenuItem } from "@/components/ui/menu";
import { api, message } from "@/lib/client";
import type { SkillCard, SkillDetails } from "@/lib/skills/types";

const FILTERS = [
  ["all", "All"],
  ["on", "On"],
  ["mine", "Yours"],
  ["builtin", "Built in"],
] as const;
type Filter = (typeof FILTERS)[number][0];

const SOURCES = {
  builtin: "From Elixpo",
  written: "Written by you",
  upload: "Uploaded",
  github: "From GitHub",
  chat: "Made in a chat",
};

/** What the editor starts from. Without an id it makes a new skill. */
interface Draft {
  id?: string;
  name: string;
  description: string;
  body: string;
  files: SkillDetails["files"];
}
const EMPTY: Draft = { name: "", description: "", body: "", files: [] };

const isOn = (skill: SkillCard) => skill.on || skill.projects.length > 0;

export function Skills() {
  const [skills, setSkills] = useState<SkillCard[] | null>(null);
  const [failed, setFailed] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [importing, setImporting] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  const load = useCallback(
    () =>
      api<{ skills: SkillCard[] }>("/api/skills")
        .then((data) => {
          setSkills(data.skills);
          setFailed("");
        })
        .catch((error) => setFailed(message(error))),
    [],
  );
  useEffect(() => {
    load();
  }, [load]);

  const change = (next: SkillCard) =>
    setSkills((all) => all?.map((skill) => (skill.id === next.id ? { ...skill, ...next } : skill)) ?? null);
  const turn = async (skill: SkillCard, on: boolean) => {
    change({ ...skill, on });
    try {
      await api(`/api/skills/${skill.id}/switch`, { method: "PUT", body: { on } });
    } catch (error) {
      change(skill);
      toast.error(message(error));
    }
  };
  /** Shows a new skill, so it is read before it is switched on. */
  const added = async ({ skill, skipped }: { skill: SkillDetails; skipped: string[] }) => {
    await load();
    setOpen(skill.id);
    if (skipped.length) toast.message(`Left out ${skipped.length} files that are not text: ${skipped.join(", ")}`);
  };
  const upload = async (file: File) => {
    const form = new FormData();
    form.set("file", file);
    try {
      await added(await api("/api/skills", { body: form }));
    } catch (error) {
      toast.error(message(error));
    }
  };

  const needle = query.trim().toLowerCase();
  const shown = skills?.filter(
    (skill) =>
      (filter === "all" || (filter === "on" ? isOn(skill) : (skill.source === "builtin") === (filter === "builtin"))) &&
      `${skill.name} ${skill.title} ${skill.description}`.toLowerCase().includes(needle),
  );
  const mine = shown?.filter((skill) => skill.source !== "builtin") ?? [];
  const builtin = shown?.filter((skill) => skill.source === "builtin") ?? [];
  const cards = (list: SkillCard[]) => (
    <div className="card-grid skill-grid">
      {list.map((skill) => (
        <article className="card skill-card" key={skill.id}>
          <button type="button" className="skill-open" onClick={() => setOpen(skill.id)}>
            <span className="project-icon">
              <BookMarked size={19} />
            </span>
            <h3>{skill.title}</h3>
            <p className="clamp">{skill.description}</p>
          </button>
          <footer>
            <small>
              {SOURCES[skill.source]}
              {!skill.on &&
                skill.projects.length > 0 &&
                `, on in ${skill.projects.length} ${skill.projects.length === 1 ? "project" : "projects"}`}
            </small>
            <input
              type="checkbox"
              className="switch"
              aria-label={`Use ${skill.title} in every chat`}
              checked={skill.on}
              onChange={(event) => turn(skill, event.target.checked)}
            />
          </footer>
        </article>
      ))}
    </div>
  );

  return (
    <div className="app-page">
      <header className="toolbar">
        <div>
          <h1>Skills</h1>
          <p>
            Written know-how for tasks you repeat. Chat reads a skill when a request fits it, or when you type / and
            pick one. The same files work in Crumb.
          </p>
        </div>
        <Menu
          className="btn btn-dark"
          align="end"
          trigger={
            <>
              <Plus size={16} /> Add a skill
            </>
          }
        >
          <MenuItem icon={<PencilLine size={17} />} note="In a simple form" onSelect={() => setDraft(EMPTY)}>
            Write one
          </MenuItem>
          <MenuItem
            icon={<FileUp size={17} />}
            note="A SKILL.md or a zip of its folder"
            onSelect={() => picker.current?.click()}
          >
            Upload a file
          </MenuItem>
          <MenuItem
            icon={<GitBranch size={17} />}
            note="A folder in a public repository"
            onSelect={() => setImporting(true)}
          >
            Import from GitHub
          </MenuItem>
        </Menu>
        <input
          ref={picker}
          type="file"
          hidden
          accept=".md,.zip"
          aria-label="Skill file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) upload(file);
          }}
        />
      </header>
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Show">
          {FILTERS.map(([value, label]) => (
            <button type="button" key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {label}
            </button>
          ))}
        </div>
        <label className="search-field">
          <Search size={16} />
          <input
            type="search"
            placeholder="Find a skill"
            aria-label="Find a skill"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>

      {failed && !skills && (
        <div className="empty" role="alert">
          <p>{failed}</p>
          <button type="button" className="btn" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {!skills && !failed && (
        <div className="card-grid skill-grid" role="status" aria-label="Loading skills">
          {Array.from({ length: 6 }, (_, index) => (
            <div className="card skill-card skill-wait" key={index} />
          ))}
        </div>
      )}
      {shown && !shown.length && (
        <div className="empty">
          <p>
            {needle
              ? `No skill matches “${query.trim()}”.`
              : filter === "on"
                ? "No skill is on. Switch one on and Chat uses it when it fits."
                : "You have not added a skill yet. Write down how you like a task done, and Chat follows it every time."}
          </p>
          {!needle && filter === "mine" && (
            <button type="button" className="btn btn-dark" onClick={() => setDraft(EMPTY)}>
              Write a skill
            </button>
          )}
        </div>
      )}
      {mine.length > 0 && (
        <section>
          {filter !== "mine" && <h2 className="skill-heading">Yours</h2>}
          {cards(mine)}
        </section>
      )}
      {builtin.length > 0 && (
        <section>
          {filter !== "builtin" && <h2 className="skill-heading">From Elixpo</h2>}
          {cards(builtin)}
        </section>
      )}

      {open && (
        <Details
          key={open}
          id={open}
          onClose={() => setOpen(null)}
          onChange={change}
          onDeleted={() => {
            setOpen(null);
            load();
          }}
          onEdit={(next) => {
            setOpen(null);
            setDraft(next);
          }}
        />
      )}
      {draft && (
        <Editor
          draft={draft}
          onClose={() => setDraft(null)}
          onSaved={async (skill) => {
            setDraft(null);
            await load();
            setOpen(skill.id);
          }}
        />
      )}
      {importing && (
        <GitHubImport
          onClose={() => setImporting(false)}
          onAdded={async (result) => {
            setImporting(false);
            await added(result);
          }}
        />
      )}
    </div>
  );
}

function Details({
  id,
  onClose,
  onChange,
  onDeleted,
  onEdit,
}: {
  id: string;
  onClose: () => void;
  onChange: (skill: SkillCard) => void;
  onDeleted: () => void;
  onEdit: (draft: Draft) => void;
}) {
  const [skill, setSkill] = useState<SkillDetails | null>(null);
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [file, setFile] = useState("SKILL.md");
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ skill: SkillDetails }>(`/api/skills/${id}`)
      .then((data) => setSkill(data.skill))
      .catch((reason) => setError(message(reason)));
    api<{ projects: { id: string; name: string }[] }>("/api/projects")
      .then((data) => setProjects(data.projects))
      .catch(() => {});
  }, [id]);

  if (!skill) {
    return (
      <Dialog title="Skill" className="dialog-wide" onClose={onClose}>
        <p className="muted" role="status">
          {error || "Loading"}
        </p>
      </Dialog>
    );
  }
  const own = skill.source !== "builtin";
  const others = skill.files.filter((f) => f.path !== "SKILL.md");
  const shown = skill.files.find((f) => f.path === file) ?? skill.files[0];
  const turn = async (on: boolean, projectId?: string) => {
    try {
      const { skill: next } = await api<{ skill: SkillCard }>(`/api/skills/${id}/switch`, {
        method: "PUT",
        body: { on, project_id: projectId },
      });
      setSkill({ ...skill, ...next });
      onChange(next);
    } catch (reason) {
      toast.error(message(reason));
    }
  };
  const command = `/skills add ${skill.name} skills/local/${skill.name}/SKILL.md\n/skills load ${skill.name}`;

  return (
    <Dialog title={skill.title} className="dialog-wide" onClose={onClose}>
      <p className="muted skill-about">{skill.description}</p>
      <p className="meta">
        {SOURCES[skill.source]}
        {skill.sourceUrl && (
          <>
            {": "}
            <a href={skill.sourceUrl} target="_blank" rel="noreferrer noopener">
              {skill.sourceUrl.replace("https://github.com/", "").replace(/\/tree\/.*/, "")}
            </a>{" "}
            at commit {skill.sourceCommit?.slice(0, 7)}
          </>
        )}
        {skill.updatedAt ? `, ${new Date(skill.updatedAt).toLocaleDateString()}` : ""}
      </p>
      {!isOn(skill) && (skill.source === "upload" || skill.source === "github") && (
        <p className="skill-note">
          Read it before you switch it on. A skill tells Chat how to work. It cannot give Chat new permissions or tools.
        </p>
      )}

      <label className="switch-row">
        <span>
          <strong>Use in every chat</strong>
          <p>Chat reads it when a request fits.</p>
        </span>
        <input type="checkbox" className="switch" checked={skill.on} onChange={(event) => turn(event.target.checked)} />
      </label>
      {projects.length > 0 && (
        <details className="skill-projects" open={skill.projects.length > 0}>
          <summary>
            Only in some projects <ChevronDown size={15} />
          </summary>
          {projects.map((project) => (
            <label className="switch-row" key={project.id}>
              <span>{project.name}</span>
              <input
                type="checkbox"
                className="switch"
                checked={skill.on || skill.projects.includes(project.id)}
                disabled={skill.on}
                onChange={(event) => turn(event.target.checked, project.id)}
              />
            </label>
          ))}
        </details>
      )}

      <div className="skill-files">
        <div role="group" aria-label="Files">
          {skill.files.map((f) => (
            <button type="button" key={f.path} aria-pressed={f.path === shown.path} onClick={() => setFile(f.path)}>
              {f.path}
            </button>
          ))}
          <CopyButton text={shown.content} label={`Copy ${shown.path}`} />
        </div>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard must reach it */}
        <pre tabIndex={0} role="region" aria-label={shown.path}>
          {shown.content}
        </pre>
      </div>

      <details className="skill-projects">
        <summary>
          Use it in Crumb <ChevronDown size={15} />
        </summary>
        <p className="muted">
          Download the zip and unpack it in your project. It puts the skill in <code>skills/local/{skill.name}</code>.
          Then type this in Crumb:
        </p>
        <div className="skill-command">
          <pre>{command}</pre>
          <CopyButton text={command} label="Copy the commands" />
        </div>
      </details>

      <div className="dialog-actions skill-actions">
        {own && (
          <button
            type="button"
            className="btn btn-danger"
            onClick={async () => {
              const yes = await confirm({
                title: "Delete this skill?",
                text: `“${skill.title}” is removed from every chat and project.`,
                action: "Delete",
                danger: true,
              });
              if (!yes) return;
              try {
                await api(`/api/skills/${id}`, { method: "DELETE" });
                onDeleted();
              } catch (reason) {
                toast.error(message(reason));
              }
            }}
          >
            <Trash2 size={15} /> Delete
          </button>
        )}
        <a className="btn" href={`/api/skills/${id}/export`} download={`${skill.name}.zip`}>
          <Download size={15} /> Download
        </a>
        <button
          type="button"
          className="btn"
          onClick={() =>
            onEdit({
              id: own ? id : undefined,
              name: skill.name,
              description: skill.description,
              body: skill.body,
              files: others,
            })
          }
        >
          <PencilLine size={15} /> {own ? "Edit" : "Make my own version"}
        </button>
      </div>
    </Dialog>
  );
}

function Editor({
  draft,
  onClose,
  onSaved,
}: {
  draft: Draft;
  onClose: () => void;
  onSaved: (skill: SkillDetails) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [changed, setChanged] = useState(false);
  const close = async () => {
    if (changed) {
      const yes = await confirm({ title: "Close without saving?", text: "Your changes are lost.", action: "Close" });
      if (!yes) return;
    }
    onClose();
  };
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const body = { ...Object.fromEntries(new FormData(event.currentTarget)), files: draft.files };
    setBusy(true);
    setError("");
    try {
      const { skill } = await api<{ skill: SkillDetails }>(draft.id ? `/api/skills/${draft.id}` : "/api/skills", {
        method: draft.id ? "PUT" : "POST",
        body,
      });
      // Its author has read it, so a new one is switched on at once.
      if (!draft.id) await api(`/api/skills/${skill.id}/switch`, { method: "PUT", body: { on: true } });
      toast.success(draft.id ? "Saved" : "Saved and switched on");
      onSaved(skill);
    } catch (reason) {
      setError(message(reason));
      setBusy(false);
    }
  };
  return (
    <Dialog title={draft.id ? "Edit skill" : "New skill"} className="dialog-wide" onClose={close}>
      <form onSubmit={save} onChange={() => setChanged(true)}>
        <label className="field">
          <span>Name</span>
          <input
            className="input"
            name="name"
            required
            maxLength={64}
            defaultValue={draft.name}
            placeholder="weekly-report"
            autoComplete="off"
          />
        </label>
        <label className="field">
          <span>When to use it</span>
          <textarea
            className="input"
            name="description"
            required
            rows={2}
            maxLength={1024}
            defaultValue={draft.description}
            placeholder="Writes my weekly report from rough notes. Use when I paste notes and ask for the report."
          />
        </label>
        <label className="field">
          <span>Instructions</span>
          <textarea
            className="input skill-editor"
            name="body"
            required
            rows={14}
            maxLength={60_000}
            defaultValue={draft.body}
            placeholder={
              "1. Group the notes by project.\n2. Start with what changed since last week.\n3. Keep it under 200 words."
            }
          />
        </label>
        {draft.files.length > 0 && (
          <p className="muted">Kept as they are: {draft.files.map((file) => file.path).join(", ")}</p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="btn btn-dark" disabled={busy}>
            {busy ? "Saving" : draft.id ? "Save" : "Save and switch on"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function GitHubImport({
  onClose,
  onAdded,
}: {
  onClose: () => void;
  onAdded: (result: { skill: SkillDetails; skipped: string[] }) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Dialog title="Import from GitHub" onClose={onClose}>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          const github = new FormData(event.currentTarget).get("github");
          setBusy(true);
          setError("");
          try {
            onAdded(await api("/api/skills", { body: { github } }));
          } catch (reason) {
            setError(message(reason));
            setBusy(false);
          }
        }}
      >
        <label className="field">
          <span>Link to the skill's folder</span>
          <input
            className="input"
            name="github"
            type="url"
            required
            maxLength={500}
            placeholder="https://github.com/owner/repo/tree/main/skills/name"
          />
        </label>
        <p className="muted">
          The folder must be public and hold a SKILL.md. Chat keeps a copy from the current commit, so later changes
          there do not reach you. It stays off until you have read it and switch it on.
        </p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-dark" disabled={busy}>
            {busy ? "Importing" : "Import"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
