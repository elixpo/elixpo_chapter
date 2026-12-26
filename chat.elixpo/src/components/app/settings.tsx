"use client";

import {
  Archive,
  ArrowUpRight,
  Brain,
  CreditCard,
  HardDrive,
  LogOut,
  Palette,
  Plug,
  Smile,
  Trash2,
  UserRound,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { CreditPacks } from "@/components/site/plans";
import { Avatar } from "@/components/ui/avatar";
import { confirm } from "@/components/ui/confirm";
import { Select } from "@/components/ui/menu";
import { PLANS } from "@/lib/billing/plans";
import type { Conversation } from "@/lib/chat/db";
import { FORMATS, LENGTHS, PERSONAS, type PersonaId, type Preferences } from "@/lib/chat/preferences";
import { api, message } from "@/lib/client";
import { signOut, useAccount } from "./app-shell";
import { ConnectorsPanel } from "./connectors-panel";
import { StoragePanel } from "./storage-panel";

interface Settings {
  customInstructions: string;
  memoryEnabled: boolean;
  preferences: Preferences;
}
type Change = Partial<Omit<Settings, "preferences">> & { preferences?: Partial<Preferences> };

const SECTIONS = [
  { id: "general", label: "General", icon: Palette },
  { id: "personality", label: "Personality", icon: Smile },
  { id: "memory", label: "Memory", icon: Brain },
  { id: "plan", label: "Plan and usage", icon: CreditCard },
  { id: "connectors", label: "Connected apps", icon: Plug },
  { id: "storage", label: "File storage", icon: HardDrive },
  { id: "archived", label: "Archived chats", icon: Archive },
  { id: "account", label: "Account", icon: UserRound },
] as const;
type Section = (typeof SECTIONS)[number]["id"];

const fail = (error: unknown) => {
  toast.error(message(error));
};

function sectionFromAddress(): Section {
  const query = new URLSearchParams(window.location.search);
  if (query.has("cloudinary")) return "storage";
  if (query.has("connector")) return "connectors";
  if (query.has("upgraded") || query.has("credited")) return "plan";
  return SECTIONS.find((s) => s.id === query.get("section"))?.id ?? "general";
}

/** `section` is the address's own value, so a menu link works while Settings is open. */
export function SettingsView({ section: asked }: { section?: string }) {
  const [section, setSection] = useState<Section>("general");
  const [settings, setSettings] = useState<Settings | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the address changes
  useEffect(() => setSection(sectionFromAddress()), [asked]);
  useEffect(() => {
    api<Settings>("/api/settings").then(setSettings).catch(fail);
  }, []);

  const save = useCallback(
    (change: Change) =>
      api<Settings>("/api/settings", { method: "PATCH", body: change })
        .then((next) => {
          setSettings(next);
          toast.success("Saved");
        })
        .catch(fail),
    [],
  );
  const open = (id: Section) => {
    setSection(id);
    window.history.replaceState(null, "", `/settings?section=${id}`);
  };

  return (
    <div className="app-page settings">
      <header>
        <h1>Settings</h1>
      </header>
      <div className="settings-body">
        <nav className="settings-nav" aria-label="Settings">
          {SECTIONS.map(({ id, label, icon: Icon }) => (
            <button
              type="button"
              key={id}
              aria-current={section === id ? "page" : undefined}
              // On a phone the list scrolls sideways, so the open section is brought into view.
              ref={(element) => {
                const list = element?.parentElement;
                if (section === id && list) list.scrollLeft = element.offsetLeft - list.offsetLeft - 16;
              }}
              onClick={() => open(id)}
            >
              <Icon size={17} /> {label}
            </button>
          ))}
        </nav>
        <div>
          {section === "general" && <General />}
          {section === "personality" && settings && <Personality settings={settings} save={save} />}
          {section === "memory" && settings && <Memory settings={settings} save={save} />}
          {section === "plan" && <PlanAndUsage />}
          {section === "connectors" && <ConnectorsPanel />}
          {section === "storage" && <StoragePanel />}
          {section === "archived" && <Archived />}
          {section === "account" && <AccountSection />}
        </div>
      </div>
    </div>
  );
}

function General() {
  const [theme, setTheme] = useState("light");
  useEffect(() => setTheme(localStorage.getItem("theme") ?? "light"), []);
  const choose = (next: string) => {
    setTheme(next);
    localStorage.setItem("theme", next);
    const dark = next === "dark" || (next === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    if (dark) document.documentElement.dataset.theme = "dark";
    else delete document.documentElement.dataset.theme;
  };
  return (
    <>
      <section className="panel">
        <h2>Appearance</h2>
        <div className="theme-choices" role="group" aria-label="Theme">
          {["light", "dark", "system"].map((name) => (
            <button
              type="button"
              key={name}
              data-look={name}
              aria-pressed={theme === name}
              onClick={() => choose(name)}
            >
              <span aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              {name === "system" ? "Match my device" : name[0].toUpperCase() + name.slice(1)}
            </button>
          ))}
        </div>
      </section>
      <section className="panel">
        <h2>Keyboard</h2>
        <ul className="rows">
          {[
            ["Search your chats", "Ctrl K"],
            ["Send a message", "Enter"],
            ["Start a new line", "Shift Enter"],
            ["Rename a chat", "Double-click its name"],
          ].map(([what, keys]) => (
            <li key={what}>
              {what} <kbd>{keys}</kbd>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

function Personality({ settings, save }: { settings: Settings; save: (change: Change) => void }) {
  const { preferences } = settings;
  const [draft, setDraft] = useState({
    nickname: preferences.nickname,
    work: preferences.work,
    instructions: settings.customInstructions,
  });
  const changed =
    draft.nickname !== preferences.nickname ||
    draft.work !== preferences.work ||
    draft.instructions !== settings.customInstructions;
  const options = (from: Record<string, { name: string }>) =>
    Object.entries(from).map(([value, { name }]) => ({ value, label: name }));

  return (
    <>
      <section className="panel">
        <h2>Who answers</h2>
        <div className="personas" role="group" aria-label="Personality">
          {(Object.keys(PERSONAS) as PersonaId[]).map((id) => (
            <button
              type="button"
              key={id}
              aria-pressed={preferences.persona === id}
              onClick={() => save({ preferences: { persona: id } })}
            >
              <strong>
                {id === "lumi" && <img src="/logo.ico" width={24} height={24} alt="" />} {PERSONAS[id].name}
              </strong>
              <span>{PERSONAS[id].summary}</span>
              <q>{PERSONAS[id].sample}</q>
            </button>
          ))}
        </div>
        <div className="switch-row">
          <span>
            <strong>Answer length</strong>
          </span>
          <Select
            label="Answer length"
            align="end"
            value={preferences.length}
            options={options(LENGTHS)}
            onChange={(length) => save({ preferences: { length: length as Preferences["length"] } })}
          />
        </div>
        <div className="switch-row" style={{ borderBottom: 0, paddingBottom: 0 }}>
          <span>
            <strong>Layout</strong>
          </span>
          <Select
            label="Layout"
            align="end"
            value={preferences.format}
            options={options(FORMATS)}
            onChange={(format) => save({ preferences: { format: format as Preferences["format"] } })}
          />
        </div>
      </section>
      <form
        className="panel"
        onSubmit={(event) => {
          event.preventDefault();
          save({
            customInstructions: draft.instructions,
            preferences: { nickname: draft.nickname, work: draft.work },
          });
        }}
      >
        <h2>About you</h2>
        <div className="field-pair">
          <label className="field">
            <span>What should we call you?</span>
            <input
              className="input"
              maxLength={60}
              value={draft.nickname}
              onChange={(e) => setDraft({ ...draft, nickname: e.target.value })}
            />
          </label>
          <label className="field">
            <span>What do you do?</span>
            <input
              className="input"
              maxLength={200}
              placeholder="I teach biology to 14 year olds"
              value={draft.work}
              onChange={(e) => setDraft({ ...draft, work: e.target.value })}
            />
          </label>
        </div>
        <label className="field">
          <span>Instructions for every chat</span>
          <textarea
            className="input"
            rows={5}
            maxLength={4000}
            placeholder="Use metric units. Write in British English."
            value={draft.instructions}
            onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
          />
        </label>
        <div className="dialog-actions" style={{ marginTop: 0 }}>
          <button type="submit" className="btn btn-dark" disabled={!changed}>
            Save
          </button>
        </div>
      </form>
    </>
  );
}

function Memory({ settings, save }: { settings: Settings; save: (change: Change) => void }) {
  const [memories, setMemories] = useState<{ id: string; content: string }[] | null>(null);
  const [fact, setFact] = useState("");
  useEffect(() => {
    api<{ memories: { id: string; content: string }[] }>("/api/memories")
      .then((data) => setMemories(data.memories))
      .catch(fail);
  }, []);
  return (
    <>
      <section className="panel">
        <h2>How memory works</h2>
        <label className="switch-row">
          <span>
            <strong>Use memory</strong>
            <p>Bring saved facts into every chat.</p>
          </span>
          <input
            type="checkbox"
            checked={settings.memoryEnabled}
            onChange={(e) => save({ memoryEnabled: e.target.checked })}
          />
        </label>
        <label className="switch-row" style={{ borderBottom: 0, paddingBottom: 0 }}>
          <span>
            <strong>Save useful facts on its own</strong>
            <p>When this is off, a fact is saved only when you ask. You can delete any of them below.</p>
          </span>
          <input
            type="checkbox"
            disabled={!settings.memoryEnabled}
            checked={settings.memoryEnabled && settings.preferences.autoMemory}
            onChange={(e) => save({ preferences: { autoMemory: e.target.checked } })}
          />
        </label>
      </section>
      <section className="panel">
        <h2>Saved facts{memories?.length ? ` (${memories.length})` : ""}</h2>
        <form
          className="inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!fact.trim()) return;
            api<{ memory: { id: string; content: string } }>("/api/memories", { body: { content: fact } })
              .then(({ memory }) => {
                setMemories((all) => [memory, ...(all ?? [])]);
                setFact("");
              })
              .catch(fail);
          }}
        >
          <input
            className="input"
            maxLength={500}
            aria-label="Add a fact"
            placeholder="I am vegetarian"
            value={fact}
            onChange={(e) => setFact(e.target.value)}
          />
          <button type="submit" className="btn">
            Add
          </button>
        </form>
        {memories?.length === 0 && <p className="muted">Nothing saved yet.</p>}
        <ul className="rows">
          {memories?.map((memory) => (
            <li key={memory.id}>
              <span>{memory.content}</span>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Forget: ${memory.content}`}
                title="Forget"
                onClick={() =>
                  api(`/api/memories/${memory.id}`, { method: "DELETE" })
                    .then(() => setMemories((all) => all?.filter((m) => m.id !== memory.id) ?? null))
                    .catch(fail)
                }
              >
                <Trash2 size={16} />
              </button>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

interface Usage {
  plan: { id: keyof typeof PLANS; name: string; expiresAt: string | null };
  used: number;
  limit: number;
  extra: number;
  history: { day: string; kind: string; credits: number }[];
}
const KIND_NAMES: Record<string, string> = {
  text: "Chat",
  search: "Web search",
  image: "Images",
  video: "Video",
  audio: "Voice, speech and music",
  transcription: "Dictation",
  sandbox: "Sandbox time",
};

function PlanAndUsage() {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const load = () => api<Usage>("/api/usage").then(setUsage).catch(fail);
    load();
    const query = new URLSearchParams(window.location.search);
    if (!query.has("upgraded") && !query.has("credited")) return;
    toast.success(
      query.has("credited")
        ? "Payment received. Your credits arrive in a moment."
        : "Payment received. Your plan updates in a moment.",
    );
    window.history.replaceState(null, "", "/settings?section=plan");
    // The plan changes when the payment webhook arrives, usually within seconds.
    const timer = setTimeout(load, 6000);
    return () => clearTimeout(timer);
  }, []);
  if (!usage) return null;

  const cancel = async () => {
    const yes = await confirm({
      title: "Stop your plan from renewing?",
      text: "You keep it until the end of the period you have paid for.",
      action: "Stop renewing",
      danger: true,
    });
    if (!yes) return;
    api<{ endsAt: string | null }>("/api/billing/cancel", { method: "POST" })
      .then(({ endsAt }) =>
        setNotice(
          endsAt
            ? `Your plan will not renew. It ends on ${new Date(endsAt).toLocaleDateString()}.`
            : "Your plan will not renew.",
        ),
      )
      .catch(fail);
  };
  const today = new Date().toISOString().slice(0, 10);
  const days = Array.from({ length: 14 }, (_, i) =>
    new Date(Date.parse(today) - (13 - i) * 86_400_000).toISOString().slice(0, 10),
  );
  const spent = (day: string) => usage.history.filter((h) => h.day === day).reduce((sum, h) => sum + h.credits, 0);
  const top = Math.max(1, ...days.map(spent));
  const kinds = Object.entries(
    usage.history.reduce<Record<string, number>>((all, h) => {
      all[h.kind] = (all[h.kind] ?? 0) + h.credits;
      return all;
    }, {}),
  ).sort((a, b) => b[1] - a[1]);
  const left = Math.max(0, usage.limit - usage.used);

  return (
    <>
      <section className="panel plan-now">
        <div>
          <h2>{usage.plan.name}</h2>
          <p className="muted">
            {PLANS[usage.plan.id].features.join(". ")}.
            {usage.plan.expiresAt && ` Paid until ${new Date(usage.plan.expiresAt).toLocaleDateString()}.`}
          </p>
        </div>
        <div className="plan-actions">
          {usage.plan.id !== "free" && (
            <button type="button" className="btn btn-danger" onClick={cancel}>
              Cancel plan
            </button>
          )}
          <Link className="btn btn-dark" href="/pricing">
            {usage.plan.id === "free" ? "Upgrade" : "Change plan"}
          </Link>
        </div>
        {notice && <p role="status">{notice}</p>}
      </section>
      <section className="panel">
        <h2>Today</h2>
        <p className="big-number">
          {left.toLocaleString()}{" "}
          <small>of {usage.limit.toLocaleString()} credits left. They refill at 00:00 UTC.</small>
        </p>
        <div
          className="meter"
          role="meter"
          aria-label="Credits used today"
          aria-valuemin={0}
          aria-valuemax={usage.limit}
          aria-valuenow={Math.min(usage.used, usage.limit)}
        >
          <i style={{ width: `${(left / usage.limit) * 100}%` }} />
        </div>
      </section>
      <section className="panel" id="extra">
        <h2>Extra credits</h2>
        <p className="big-number">
          {usage.extra.toLocaleString()} <small>left. Used after the daily ones. They do not expire.</small>
        </p>
        <CreditPacks />
      </section>
      <section className="panel">
        <h2>Last 14 days</h2>
        <ol className="day-bars">
          {days.map((day) => (
            <li key={day} title={`${new Date(day).toLocaleDateString()}: ${spent(day).toLocaleString()} credits`}>
              <i style={{ height: `${(spent(day) / top) * 100}%` }} />
              <span>{Number(day.slice(8))}</span>
              <span className="sr-only">{spent(day)} credits</span>
            </li>
          ))}
        </ol>
        <ul className="rows">
          {kinds.map(([kind, credits]) => (
            <li key={kind}>
              {KIND_NAMES[kind] ?? kind} <strong>{credits.toLocaleString()}</strong>
            </li>
          ))}
        </ul>
        {!kinds.length && <p className="muted">No credits used in this time.</p>}
      </section>
    </>
  );
}

function Archived() {
  const [chats, setChats] = useState<Conversation[] | null>(null);
  useEffect(() => {
    api<{ chats: Conversation[] }>("/api/chats?archived=1")
      .then((data) => setChats(data.chats))
      .catch(fail);
  }, []);
  return (
    <section className="panel">
      <h2>Archived chats</h2>
      {chats?.length === 0 && <p className="muted">Archive a chat from its menu to keep it out of the sidebar.</p>}
      <ul className="rows">
        {chats?.map((chat) => (
          <li key={chat.id}>
            <Link href={`/chat/${chat.id}`}>{chat.title}</Link>
            <button
              type="button"
              className="btn btn-small"
              onClick={() =>
                api(`/api/chats/${chat.id}`, { method: "PATCH", body: { archived: false } })
                  .then(() => {
                    setChats((all) => all?.filter((c) => c.id !== chat.id) ?? null);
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
  );
}

function AccountSection() {
  const account = useAccount();
  if (!account) return null;
  return (
    <section className="panel">
      <div className="account-card">
        <Avatar name={account.displayName} src={account.avatarUrl} size={72} />
        <div>
          <h2>{account.displayName}</h2>
          {account.username && <p>@{account.username}</p>}
          <p className="muted">{account.email}</p>
        </div>
      </div>
      <p className="muted">
        Your name, picture and sign-in belong to your Elixpo account, which also works on LixBlogs, LixSketch and the
        other Elixpo apps. To erase everything here, delete that account.
      </p>
      <div className="plan-actions">
        <a className="btn" href="https://accounts.elixpo.com/dashboard" target="_blank" rel="noreferrer">
          Manage Elixpo account <ArrowUpRight size={15} />
        </a>
        <button type="button" className="btn" onClick={signOut}>
          <LogOut size={15} /> Sign out
        </button>
      </div>
    </section>
  );
}
