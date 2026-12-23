"use client";

import { Trash2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { Conversation } from "@/lib/chat/db";
import { api, message } from "@/lib/client";
import { useAccount } from "./app-shell";
import { StoragePanel } from "./storage-panel";

interface Settings {
  customInstructions: string;
  memoryEnabled: boolean;
}
interface Usage {
  plan: { id: string; name: string; expiresAt: number | null };
  used: number;
  limit: number;
}
interface Memory {
  id: string;
  content: string;
}

export function SettingsView() {
  const account = useAccount();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState("");
  const [usage, setUsage] = useState<Usage | null>(null);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [archived, setArchived] = useState<Conversation[]>([]);
  const [fact, setFact] = useState("");
  const [theme, setTheme] = useState("light");
  const [plan, setPlan] = useState("");

  const fail = useCallback((error: unknown) => toast.error(message(error)), []);
  useEffect(() => {
    setTheme(localStorage.getItem("theme") ?? "light");
    api<Settings>("/api/settings")
      .then((loaded) => {
        setSettings(loaded);
        setDraft(loaded.customInstructions);
      })
      .catch(fail);
    api<{ memories: Memory[] }>("/api/memories")
      .then((data) => setMemories(data.memories))
      .catch(fail);
    api<{ chats: Conversation[] }>("/api/chats?archived=1")
      .then((data) => setArchived(data.chats))
      .catch(fail);
    const loadUsage = () => api<Usage>("/api/usage").then(setUsage).catch(fail);
    loadUsage();
    if (new URLSearchParams(window.location.search).has("upgraded")) {
      toast.success("Payment received. Your plan updates in a moment.");
      window.history.replaceState(null, "", "/settings");
      // The plan changes when the payment webhook arrives, usually within seconds.
      const timer = setTimeout(loadUsage, 6000);
      return () => clearTimeout(timer);
    }
  }, [fail]);

  const save = (change: Partial<Settings>) =>
    api<Settings>("/api/settings", { method: "PATCH", body: change })
      .then((next) => {
        setSettings(next);
        toast.success("Saved");
      })
      .catch(fail);
  const chooseTheme = (next: string) => {
    setTheme(next);
    localStorage.setItem("theme", next);
    const dark = next === "dark" || (next === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    if (dark) document.documentElement.dataset.theme = "dark";
    else delete document.documentElement.dataset.theme;
  };

  return (
    <div className="app-page" style={{ maxWidth: 820 }}>
      <header>
        <h1>Settings</h1>
      </header>

      <section className="panel">
        <h2>Plan and usage</h2>
        {usage && (
          <>
            <p>
              You are on <strong>{usage.plan.name}</strong>
              {usage.plan.expiresAt ? `, paid until ${new Date(usage.plan.expiresAt).toLocaleDateString()}` : ""}. You
              have used {usage.used.toLocaleString()} of {usage.limit.toLocaleString()} credits today.
            </p>
            <div
              className="meter"
              role="meter"
              aria-label="Credits used today"
              aria-valuemin={0}
              aria-valuemax={usage.limit}
              aria-valuenow={Math.min(usage.used, usage.limit)}
            >
              <i style={{ width: `${Math.min(100, (usage.used / usage.limit) * 100)}%` }} />
            </div>
            <div className="dialog-actions">
              {usage.plan.id !== "free" && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => {
                    if (!window.confirm("Stop your plan from renewing? You keep it until the end of the paid period."))
                      return;
                    api<{ endsAt: string | null }>("/api/billing/cancel", { method: "POST" })
                      .then(({ endsAt }) =>
                        setPlan(
                          endsAt
                            ? `Your plan will not renew. It ends on ${new Date(endsAt).toLocaleDateString()}.`
                            : "Your plan will not renew.",
                        ),
                      )
                      .catch(fail);
                  }}
                >
                  Cancel plan
                </button>
              )}
              <Link className="btn btn-dark" href="/pricing">
                {usage.plan.id === "free" ? "Upgrade" : "Change plan"}
              </Link>
            </div>
            {plan && <p role="status">{plan}</p>}
          </>
        )}
      </section>

      <section className="panel">
        <h2>Your instructions</h2>
        <label className="field">
          <span>What should the agent know or do in every chat?</span>
          <textarea
            className="input"
            rows={5}
            maxLength={4000}
            placeholder="I teach biology. Keep answers short and use metric units."
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        </label>
        <div className="dialog-actions" style={{ marginTop: 0 }}>
          <button
            type="button"
            className="btn btn-dark"
            disabled={!settings || draft === settings.customInstructions}
            onClick={() => save({ customInstructions: draft })}
          >
            Save
          </button>
        </div>
      </section>

      <section className="panel">
        <h2>Memory</h2>
        {settings && (
          <label className="switch-row">
            <span>
              <strong>Use memory</strong>
              <p>The agent can save facts you ask it to remember, and use them in later chats.</p>
            </span>
            <input
              type="checkbox"
              checked={settings.memoryEnabled}
              onChange={(e) => save({ memoryEnabled: e.target.checked })}
            />
          </label>
        )}
        <ul className="rows">
          {memories.map((memory) => (
            <li key={memory.id}>
              <span>{memory.content}</span>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Forget: ${memory.content}`}
                onClick={() =>
                  api(`/api/memories/${memory.id}`, { method: "DELETE" })
                    .then(() => setMemories((all) => all.filter((m) => m.id !== memory.id)))
                    .catch(fail)
                }
              >
                <Trash2 size={16} />
              </button>
            </li>
          ))}
        </ul>
        <form
          style={{ display: "flex", gap: "0.6rem", marginTop: "1rem" }}
          onSubmit={(event) => {
            event.preventDefault();
            if (!fact.trim()) return;
            api<{ memory: Memory }>("/api/memories", { body: { content: fact } })
              .then(({ memory }) => {
                setMemories((all) => [memory, ...all]);
                setFact("");
              })
              .catch(fail);
          }}
        >
          <input
            className="input"
            maxLength={500}
            aria-label="Add a memory"
            placeholder="Add something to remember"
            value={fact}
            onChange={(e) => setFact(e.target.value)}
          />
          <button type="submit" className="btn">
            Add
          </button>
        </form>
      </section>

      <section className="panel">
        <h2>Appearance</h2>
        <div className="switch-row" style={{ borderBottom: 0 }}>
          <strong>Theme</strong>
          <div className="segmented" role="group" aria-label="Theme">
            {["light", "dark", "system"].map((name) => (
              <button type="button" key={name} aria-pressed={theme === name} onClick={() => chooseTheme(name)}>
                {name[0].toUpperCase() + name.slice(1)}
              </button>
            ))}
          </div>
        </div>
      </section>

      <StoragePanel />

      {archived.length > 0 && (
        <section className="panel">
          <h2>Archived chats</h2>
          <ul className="rows">
            {archived.map((chat) => (
              <li key={chat.id}>
                <Link href={`/chat/${chat.id}`}>{chat.title}</Link>
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() =>
                    api(`/api/chats/${chat.id}`, { method: "PATCH", body: { archived: false } })
                      .then(() => {
                        setArchived((all) => all.filter((c) => c.id !== chat.id));
                        window.dispatchEvent(new Event("chats-changed"));
                      })
                      .catch(fail)
                  }
                >
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="panel">
        <h2>Account</h2>
        <p className="muted">{account ? `Signed in as ${account.email}` : ""}</p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.6rem" }}>
          <a className="btn" href="https://accounts.elixpo.com/dashboard">
            Manage Elixpo account
          </a>
          <button
            type="button"
            className="btn"
            onClick={() =>
              api("/api/auth/logout", { method: "POST" })
                .then(() => {
                  window.location.href = "/";
                })
                .catch(fail)
            }
          >
            Sign out
          </button>
        </div>
      </section>
    </div>
  );
}
