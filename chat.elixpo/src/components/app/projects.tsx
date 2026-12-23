"use client";

import { Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { uploadFile } from "@/components/chat/composer";
import type { AssetRef } from "@/lib/agent/events";
import type { Conversation, Project } from "@/lib/chat/db";
import { api, message } from "@/lib/client";

export function Projects() {
  const router = useRouter();
  const [projects, setProjects] = useState<(Project & { chats: number; files: number })[] | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    api<{ projects: (Project & { chats: number; files: number })[] }>("/api/projects")
      .then((data) => setProjects(data.projects))
      .catch((error) => toast.error(message(error)));
  }, []);

  const create = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const { project } = await api<{ project: Project }>("/api/projects", {
        body: { name: form.get("name"), description: form.get("description") },
      });
      router.push(`/projects/${project.id}`);
    } catch (error) {
      toast.error(message(error));
    }
  };

  return (
    <div className="app-page">
      <header className="toolbar" style={{ alignItems: "flex-end" }}>
        <div>
          <h1>Projects</h1>
          <p>Chats that share the same files and instructions.</p>
        </div>
        <button type="button" className="btn btn-dark" onClick={() => dialog.current?.showModal()}>
          <Plus size={16} /> New project
        </button>
      </header>
      {projects?.length === 0 && (
        <p className="empty">
          Create a project for work you come back to. Its files are available in every chat inside it.
        </p>
      )}
      <div className="card-grid">
        {projects?.map((project) => (
          <Link className="card" href={`/projects/${project.id}`} key={project.id}>
            <div className="card-body">
              <h3>{project.name}</h3>
              <p className="clamp">{project.description}</p>
              <p className="meta" style={{ marginTop: "1.4rem" }}>
                {project.chats} {project.chats === 1 ? "chat" : "chats"}, {project.files}{" "}
                {project.files === 1 ? "file" : "files"}
              </p>
            </div>
          </Link>
        ))}
      </div>
      <dialog ref={dialog} aria-label="New project">
        <form className="dialog-body" onSubmit={create}>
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
      <header className="toolbar" style={{ alignItems: "flex-end" }}>
        <div>
          <p className="meta">
            <Link href="/projects">Projects</Link>
          </p>
          <h1>{project.name}</h1>
          <p>{project.description}</p>
        </div>
        <Link className="btn btn-dark" href={`/chat/new?project=${id}`}>
          <Plus size={16} /> New chat here
        </Link>
      </header>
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
          <p className="muted">No chats yet.</p>
        )}
      </section>
      <section className="panel">
        <div className="toolbar" style={{ margin: 0 }}>
          <h2>Files</h2>
          <button type="button" className="btn btn-small" onClick={() => picker.current?.click()}>
            Add files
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
                const asset = await uploadFile(file, id);
                setData((current) => current && { ...current, files: [...current.files, asset] });
              } catch (reason) {
                toast.error(`${file.name}: ${message(reason)}`);
              }
            }
          }}
        />
        {data.files.length ? (
          <ul className="rows">
            {data.files.map((file) => (
              <li key={file.id}>
                <span>{file.name}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Delete ${file.name}`}
                  onClick={async () => {
                    if (!window.confirm(`Delete "${file.name}"?`)) return;
                    try {
                      await api(`/api/assets/${file.id}`, { method: "DELETE" });
                      setData(
                        (current) => current && { ...current, files: current.files.filter((f) => f.id !== file.id) },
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
          <p className="muted">Text and code files added here are given to the agent in every chat in this project.</p>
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
      <div style={{ display: "flex", gap: "0.6rem" }}>
        <button
          type="button"
          className="btn"
          onClick={() => {
            const name = window.prompt("Rename project", project.name)?.trim();
            if (name) update({ name });
          }}
        >
          Rename
        </button>
        <button
          type="button"
          className="btn btn-danger"
          onClick={async () => {
            if (!window.confirm(`Delete "${project.name}"? Its chats and files are kept.`)) return;
            try {
              await api(`/api/projects/${id}`, { method: "DELETE" });
              router.push("/projects");
            } catch (reason) {
              toast.error(message(reason));
            }
          }}
        >
          Delete project
        </button>
      </div>
    </div>
  );
}
