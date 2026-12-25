"use client";

import {
  BookOpen,
  Code2,
  FileText,
  FolderClosed,
  GraduationCap,
  LoaderCircle,
  Megaphone,
  MessageSquare,
  Plus,
  Trash2,
  Upload,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { uploadFile } from "@/components/chat/composer";
import { confirm } from "@/components/ui/confirm";
import { EditableName } from "@/components/ui/editable-name";
import type { AssetRef } from "@/lib/agent/events";
import type { Conversation, Project } from "@/lib/chat/db";
import { api, message } from "@/lib/client";

type ProjectCard = Project & { chats: number; files: number; recent: string[] };

const TEMPLATES = [
  {
    icon: BookOpen,
    name: "Research",
    text: "Collect sources and turn them into a report.",
    instructions:
      "Cite a source for every claim. Say when sources disagree. Keep a running list of open questions at the end of each answer.",
  },
  {
    icon: GraduationCap,
    name: "Study",
    text: "Learn a subject from your own notes.",
    instructions:
      "Teach from the attached notes first. Check understanding with one short question before moving on. Make practice questions when asked.",
  },
  {
    icon: Code2,
    name: "Code",
    text: "Keep the conventions of one codebase.",
    instructions:
      "Follow the style of the attached files. Explain the reason for a change in one line. Show only the lines that change.",
  },
  {
    icon: Megaphone,
    name: "Writing",
    text: "One voice across everything you publish.",
    instructions:
      "Match the tone of the attached examples. Offer two versions when the wording matters. Avoid clichés.",
  },
];

export function Projects() {
  const router = useRouter();
  const [projects, setProjects] = useState<ProjectCard[] | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    api<{ projects: ProjectCard[] }>("/api/projects")
      .then((data) => setProjects(data.projects))
      .catch((error) => toast.error(message(error)));
  }, []);

  const start = async (body: Record<string, unknown>) => {
    try {
      const { project } = await api<{ project: Project }>("/api/projects", { body });
      router.push(`/projects/${project.id}`);
    } catch (error) {
      toast.error(message(error));
    }
  };

  return (
    <div className="app-page">
      <header className="toolbar">
        <div>
          <h1>Projects</h1>
          <p>Chats that share the same files and instructions.</p>
        </div>
        <button type="button" className="btn btn-dark" onClick={() => dialog.current?.showModal()}>
          <Plus size={16} /> New project
        </button>
      </header>
      <div className="card-grid">
        {projects?.map((project) => (
          <Link className="card project-card" href={`/projects/${project.id}`} key={project.id}>
            <span className="project-icon">
              <FolderClosed size={19} />
            </span>
            <h3>{project.name}</h3>
            <p className="clamp">{project.description || project.instructions || "No description yet"}</p>
            {project.recent.length > 0 && (
              <ul className="project-recent">
                {project.recent.map((title, index) => (
                  <li key={index}>
                    <MessageSquare size={13} /> <span>{title}</span>
                  </li>
                ))}
              </ul>
            )}
            <small>
              {project.chats} {project.chats === 1 ? "chat" : "chats"}, {project.files}{" "}
              {project.files === 1 ? "file" : "files"}
            </small>
          </Link>
        ))}
      </div>
      <div className="toolbar section-title">
        <h2>Start from a template</h2>
      </div>
      <div className="card-grid">
        {TEMPLATES.map(({ icon: Icon, name, text, instructions }) => (
          <button
            type="button"
            className="card project-card"
            key={name}
            onClick={() => start({ name, description: text, instructions })}
          >
            <span className="project-icon">
              <Icon size={19} />
            </span>
            <h3>{name}</h3>
            <p>{text}</p>
          </button>
        ))}
      </div>
      <dialog ref={dialog} aria-label="New project">
        <form
          className="dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            start({ name: form.get("name"), description: form.get("description") });
          }}
        >
          <h2>New project</h2>
          <label className="field">
            <span>Name</span>
            <input className="input" name="name" maxLength={80} required />
          </label>
          <label className="field">
            <span>Description (optional)</span>
            <input className="input" name="description" maxLength={300} />
          </label>
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={() => dialog.current?.close()}>
              Cancel
            </button>
            <button type="submit" className="btn btn-dark">
              Create
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}

export function ProjectView({ id }: { id: string }) {
  const router = useRouter();
  const [data, setData] = useState<{ project: Project; chats: Conversation[]; files: AssetRef[] } | null>(null);
  const [instructions, setInstructions] = useState("");
  const [error, setError] = useState("");
  const [step, setStep] = useState("");
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api<{ project: Project; chats: Conversation[]; files: AssetRef[] }>(`/api/projects/${id}`)
      .then((loaded) => {
        setData(loaded);
        setInstructions(loaded.project.instructions);
      })
      .catch((reason) => setError(message(reason)));
  }, [id]);

  if (error)
    return (
      <div className="app-page">
        <p className="empty">{error}</p>
      </div>
    );
  if (!data) return null;
  const { project } = data;
  const update = async (body: Partial<Project>) => {
    try {
      const saved = await api<{ project: Project }>(`/api/projects/${id}`, { method: "PATCH", body });
      setData({ ...data, project: saved.project });
      toast.success("Saved");
    } catch (reason) {
      toast.error(message(reason));
    }
  };

  return (
    <div className="app-page">
      <header className="toolbar">
        <div>
          <Link className="back-link" href="/projects">
            Projects
          </Link>
          <h1>
            <EditableName value={project.name} label="Rename project" max={80} onSave={(name) => update({ name })} />
          </h1>
          <p>{project.description}</p>
        </div>
        <Link className="btn btn-dark" href={`/chat/new?project=${id}`}>
          <Plus size={16} /> New chat here
        </Link>
      </header>
      <div className="project-body">
        <div>
          <section className="panel">
            <h2>Chats</h2>
            {data.chats.length ? (
              <ul className="rows">
                {data.chats.map((chat) => (
                  <li key={chat.id}>
                    <Link href={`/chat/${chat.id}`}>{chat.title}</Link>
                    <span className="meta">{new Date(chat.updated_at).toLocaleDateString()}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">
                No chats yet. <Link href={`/chat/new?project=${id}`}>Start the first one</Link>
              </p>
            )}
          </section>
        </div>
        <div>
          <section className="panel">
            <div className="toolbar" style={{ margin: 0 }}>
              <h2>Files</h2>
              <button type="button" className="btn btn-small" onClick={() => picker.current?.click()}>
                <Upload size={14} /> Add files
              </button>
            </div>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={async (event) => {
                const chosen = [...(event.target.files ?? [])];
                event.target.value = "";
                for (const file of chosen) {
                  try {
                    const asset = await uploadFile(file, id, (label) => setStep(`${file.name}: ${label}`));
                    setData((current) => current && { ...current, files: [...current.files, asset] });
                  } catch (reason) {
                    toast.error(`${file.name}: ${message(reason)}`);
                  }
                }
                setStep("");
              }}
            />
            {step && (
              <p className="working" role="status">
                <LoaderCircle className="spin" size={16} /> {step}
              </p>
            )}
            {data.files.length ? (
              <ul className="rows">
                {data.files.map((file) => (
                  <li key={file.id}>
                    <span className="row-name">
                      <FileText size={16} /> {file.name}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Delete ${file.name}`}
                      onClick={async () => {
                        const yes = await confirm({
                          title: "Delete this file?",
                          text: `“${file.name}” will no longer be available in this project.`,
                          action: "Delete",
                          danger: true,
                        });
                        if (!yes) return;
                        try {
                          await api(`/api/assets/${file.id}`, { method: "DELETE" });
                          setData(
                            (current) =>
                              current && { ...current, files: current.files.filter((f) => f.id !== file.id) },
                          );
                        } catch (reason) {
                          toast.error(message(reason));
                        }
                      }}
                    >
                      <Trash2 size={16} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">
                PDF, Office, text and code files added here are used in every chat in this project. Long files are
                searched.
              </p>
            )}
          </section>
          <section className="panel">
            <h2>Instructions</h2>
            <textarea
              className="input"
              rows={6}
              maxLength={8000}
              aria-label="Project instructions"
              placeholder="How should the agent work in this project?"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
            />
            <div className="dialog-actions">
              <button
                type="button"
                className="btn btn-dark"
                disabled={instructions === project.instructions}
                onClick={() => update({ instructions })}
              >
                Save
              </button>
            </div>
          </section>
          <button
            type="button"
            className="btn btn-danger"
            onClick={async () => {
              const yes = await confirm({
                title: "Delete this project?",
                text: `The chats and files in “${project.name}” are kept.`,
                action: "Delete",
                danger: true,
              });
              if (!yes) return;
              try {
                await api(`/api/projects/${id}`, { method: "DELETE" });
                router.push("/projects");
              } catch (reason) {
                toast.error(message(reason));
              }
            }}
          >
            <Trash2 size={15} /> Delete project
          </button>
        </div>
      </div>
    </div>
  );
}
