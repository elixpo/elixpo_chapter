"use client";

import {
  CalendarClock,
  CirclePause,
  CirclePlay,
  Languages,
  LoaderCircle,
  MessageSquare,
  MoreHorizontal,
  Newspaper,
  Pencil,
  Play,
  Plus,
  Sparkles,
  Telescope,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAccount } from "@/components/app/app-shell";
import { confirm } from "@/components/ui/confirm";
import { Menu, MenuItem, MenuLine, Select } from "@/components/ui/menu";
import { ApiError, api, message } from "@/lib/client";
import { PACKS, type PackId } from "@/lib/models/packs";
import { DAYS, isRepeat, REPEATS, type Repeat, showTime, whenText } from "@/lib/tasks/schedule";
import type { TaskInput, TaskView } from "@/lib/tasks/store";

interface Loaded {
  tasks: TaskView[];
  plan: { name: string; tasks: number };
  /** Whether an email can be sent when a result is ready. */
  email: boolean;
}

type Draft = Omit<TaskInput, "date" | "days" | "monthDay"> & { date: string; days: number[]; monthDay: number };

const SUGGESTIONS: { icon: typeof Newspaper; title: string; note: string; draft: Partial<Draft> }[] = [
  {
    icon: Newspaper,
    title: "Morning news",
    note: "Every weekday at 08:00",
    draft: {
      repeat: "weekdays",
      prompt:
        "Search for the most important news of the last day about technology and science. Give me the five main stories, two sentences each, with a source for every one.",
    },
  },
  {
    icon: Telescope,
    title: "Weekly topic watch",
    note: "Every Monday at 09:00",
    draft: {
      repeat: "weekly",
      time: "09:00",
      days: [1],
      prompt:
        "Search for what changed in the last week about electric aircraft. List new products, studies and rules, with dates and sources, and say what matters most.",
    },
  },
  {
    icon: Languages,
    title: "Language practice",
    note: "Every day at 18:00",
    draft: {
      repeat: "daily",
      time: "18:00",
      prompt:
        "Write a short dialogue in Spanish at level A2 about an everyday situation. Add a list of the ten most useful words with translations, and three questions about the text.",
    },
  },
  {
    icon: Sparkles,
    title: "Monthly review",
    note: "On the 1st of every month at 10:00",
    draft: {
      repeat: "monthly",
      time: "10:00",
      monthDay: 1,
      prompt:
        "Write a one-page template for reviewing the past month: what went well, what did not, and three goals for the next one. Vary the questions so they do not repeat.",
    },
  },
];

const ORDER = [1, 2, 3, 4, 5, 6, 0];
const here = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const localDate = (days: number) => {
  const day = new Date();
  day.setDate(day.getDate() + days);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
};
const emptyDraft = (): Draft => ({
  title: "",
  prompt: "",
  pack: "balanced",
  repeat: "daily",
  time: "08:00",
  zone: here(),
  date: localDate(1),
  days: [1],
  monthDay: 1,
  creditLimit: 15,
  email: false,
  research: false,
});
const draftFrom = (task: TaskView): Draft => ({
  ...task,
  date: task.date ?? localDate(1),
  days: task.days?.length ? task.days : [1],
  monthDay: task.monthDay ?? 1,
});

export function Tasks() {
  const [data, setData] = useState<Loaded | null>(null);
  const [problem, setProblem] = useState("");
  const [form, setForm] = useState<{ id?: string; draft: Draft; key: number } | null>(null);

  const load = useCallback(() => {
    api<Loaded>("/api/tasks")
      .then((loaded) => {
        setData(loaded);
        setProblem("");
      })
      .catch((error) => setProblem(message(error)));
  }, []);
  useEffect(load, [load]);

  const running = data?.tasks.some((task) => task.running) ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => document.visibilityState === "visible" && load(), 3000);
    return () => {
      clearInterval(timer);
      // The sidebar shows the chat the task wrote to.
      window.dispatchEvent(new Event("chats-changed"));
    };
  }, [running, load]);

  const edit = (draft: Partial<Draft> = {}, id?: string) =>
    setForm({ id, draft: { ...emptyDraft(), ...draft }, key: Date.now() });
  const act = async (work: () => Promise<unknown>, done?: string) => {
    try {
      await work();
      if (done) toast.success(done);
    } catch (error) {
      const upgrade = error instanceof ApiError && error.code === "upgrade_required";
      toast.error(
        message(error),
        upgrade ? { action: { label: "See plans", onClick: () => window.location.assign("/pricing") } } : undefined,
      );
    }
    load();
  };
  const active = data?.tasks.filter((task) => task.status === "active").length ?? 0;

  return (
    <div className="app-page">
      <header className="toolbar">
        <div>
          <h1>Tasks</h1>
          <p>Work that runs on its own at the time you choose. Each result is a new chat.</p>
        </div>
        <button type="button" className="btn btn-dark" onClick={() => edit()}>
          <Plus size={16} /> New task
        </button>
      </header>

      {problem ? (
        <div className="notice" role="alert">
          <span>{problem}</span>
          <button type="button" className="btn btn-small" onClick={load}>
            Try again
          </button>
        </div>
      ) : !data ? (
        <p className="working" role="status">
          <LoaderCircle className="spin" size={16} /> Loading your tasks
        </p>
      ) : (
        <>
          {data.tasks.length > 0 && (
            <>
              <p className="task-count">
                {active} of {data.plan.tasks} active on the {data.plan.name} plan
                {active >= data.plan.tasks && (
                  <>
                    . <Link href="/pricing">See plans</Link>
                  </>
                )}
              </p>
              <ul className="task-list">
                {data.tasks.map((task) => (
                  <TaskItem key={task.id} task={task} act={act} edit={() => edit(draftFrom(task), task.id)} />
                ))}
              </ul>
            </>
          )}
          {data.tasks.length === 0 && (
            <section className="task-empty">
              <span className="project-icon">
                <CalendarClock size={19} />
              </span>
              <div>
                <h2>Nothing is scheduled yet</h2>
                <p>
                  Start from one of these, or say it in a chat: “Every weekday at 8, summarise the news on batteries.”
                </p>
              </div>
            </section>
          )}
          {data.tasks.length < 4 && (
            <>
              {data.tasks.length > 0 && (
                <div className="toolbar section-title">
                  <h2>Ideas</h2>
                </div>
              )}
              <div className="card-grid task-ideas">
                {SUGGESTIONS.map(({ icon: Icon, title, note, draft }) => (
                  <button
                    type="button"
                    className="card project-card"
                    key={title}
                    onClick={() => edit({ title, ...draft })}
                  >
                    <span className="project-icon">
                      <Icon size={19} />
                    </span>
                    <h3>{title}</h3>
                    <p>{note}</p>
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      )}
      {form && (
        <TaskForm
          key={form.key}
          id={form.id}
          start={form.draft}
          canEmail={data?.email ?? false}
          onClose={() => setForm(null)}
          onSaved={load}
        />
      )}
    </div>
  );
}

function TaskItem({
  task,
  act,
  edit,
}: {
  task: TaskView;
  act: (work: () => Promise<unknown>, done?: string) => Promise<void>;
  edit: () => void;
}) {
  const active = task.status === "active";
  const url = `/api/tasks/${task.id}`;
  const setActive = (on: boolean) =>
    act(() => api(url, { method: "PATCH", body: { active: on } }), on ? "Task resumed" : "Task paused");
  return (
    <li className="task" data-status={task.status}>
      <div className="task-main">
        <h2>
          {task.title}
          {!active && <span className="task-tag">{task.status === "done" ? "Done" : "Paused"}</span>}
        </h2>
        <p>
          {whenText(task)}
          {task.zone !== here() && ` (${task.zone.replaceAll("_", " ")})`}
        </p>
        {task.reason && (
          <p className="task-reason">
            <TriangleAlert size={14} /> <span>{task.reason}</span>
          </p>
        )}
        <p className="task-facts">
          {task.running ? (
            <span role="status">
              <LoaderCircle className="spin" size={13} /> Running now
            </span>
          ) : (
            task.nextRunAt && <span>Next: {showTime(task.nextRunAt, task.zone)}</span>
          )}
          {task.conversationId && (
            <Link href={`/chat/${task.conversationId}`}>
              <MessageSquare size={13} /> {task.running ? "Watch it" : "Last result"}
              {!task.running && task.lastRunAt ? `, ${showTime(task.lastRunAt, task.zone)}` : ""}
            </Link>
          )}
        </p>
      </div>
      <div className="task-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={task.running}
          onClick={() => act(() => api(`${url}/run`, { method: "POST" }), "The task is running")}
        >
          <Play size={14} /> Run now
        </button>
        <Menu
          className="icon-btn"
          align="end"
          label={`Options for ${task.title}`}
          trigger={<MoreHorizontal size={17} />}
        >
          <MenuItem icon={<Pencil size={16} />} onSelect={edit}>
            Edit
          </MenuItem>
          {active ? (
            <MenuItem icon={<CirclePause size={16} />} onSelect={() => setActive(false)}>
              Pause
            </MenuItem>
          ) : (
            task.status === "paused" && (
              <MenuItem icon={<CirclePlay size={16} />} onSelect={() => setActive(true)}>
                Resume
              </MenuItem>
            )
          )}
          <MenuLine />
          <MenuItem
            danger
            icon={<Trash2 size={16} />}
            onSelect={async () => {
              const yes = await confirm({
                title: "Delete this task?",
                text: `“${task.title}” will not run again. The chats it made are kept.`,
                action: "Delete",
                danger: true,
              });
              if (yes) await act(() => api(url, { method: "DELETE" }));
            }}
          >
            Delete
          </MenuItem>
        </Menu>
      </div>
    </li>
  );
}

function TaskForm({
  id,
  start,
  canEmail,
  onClose,
  onSaved,
}: {
  id?: string;
  start: Draft;
  canEmail: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const account = useAccount();
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(start);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<{ text: string; upgrade: boolean } | null>(null);
  const set = (change: Partial<Draft>) => setDraft((current) => ({ ...current, ...change }));
  const [zones] = useState(() => [...new Set([start.zone, here(), "UTC", ...Intl.supportedValuesOf("timeZone")])]);

  useEffect(() => dialog.current?.showModal(), []);

  const save = async () => {
    setSaving(true);
    setProblem(null);
    try {
      await api(id ? `/api/tasks/${id}` : "/api/tasks", { method: id ? "PATCH" : "POST", body: draft });
      toast.success(id ? "Task saved" : "Task scheduled");
      onSaved();
      dialog.current?.close();
    } catch (error) {
      setProblem({
        text: message(error),
        upgrade: error instanceof ApiError && error.code === "upgrade_required",
      });
      setSaving(false);
    }
  };

  return (
    <dialog ref={dialog} className="dialog-wide task-form" aria-label={id ? "Edit task" : "New task"} onClose={onClose}>
      <form
        className="dialog-body"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2>{id ? "Edit task" : "New task"}</h2>
        <label className="field">
          <span>Name</span>
          <input
            className="input"
            required
            maxLength={80}
            placeholder="Morning news"
            value={draft.title}
            onChange={(e) => set({ title: e.target.value })}
          />
        </label>
        <label className="field">
          <span>What to do</span>
          <textarea
            className="input"
            required
            rows={4}
            maxLength={8000}
            placeholder="Write it as you would in a chat. Nobody is there to answer questions, so say everything it needs."
            value={draft.prompt}
            onChange={(e) => set({ prompt: e.target.value })}
          />
        </label>
        <div className="task-when">
          <div className="field">
            <span>Repeats</span>
            <Select
              label="Repeats"
              value={draft.repeat}
              options={Object.entries(REPEATS).map(([value, label]) => ({ value, label }))}
              onChange={(value) => isRepeat(value) && set({ repeat: value as Repeat })}
            />
          </div>
          {draft.repeat === "once" && (
            <label className="field">
              <span>Date</span>
              <input
                className="input"
                type="date"
                required
                min={localDate(0)}
                value={draft.date}
                onChange={(e) => set({ date: e.target.value })}
              />
            </label>
          )}
          {draft.repeat === "monthly" && (
            <label className="field">
              <span>Day of the month</span>
              <input
                className="input"
                type="number"
                required
                min={1}
                max={31}
                value={draft.monthDay || ""}
                onChange={(e) => set({ monthDay: Number(e.target.value) })}
              />
            </label>
          )}
          <label className="field">
            <span>Time</span>
            <input
              className="input"
              type="time"
              required
              value={draft.time}
              onChange={(e) => set({ time: e.target.value.slice(0, 5) })}
            />
          </label>
          <div className="field">
            <span>Time zone</span>
            <Select
              label="Time zone"
              value={draft.zone}
              options={zones.map((zone) => ({ value: zone, label: zone.replaceAll("_", " ") }))}
              onChange={(zone) => set({ zone })}
            />
          </div>
        </div>
        {draft.repeat === "weekly" && (
          <fieldset className="task-days">
            <legend className="sr-only">Days</legend>
            {ORDER.map((day) => (
              <button
                type="button"
                key={day}
                aria-label={DAYS[day]}
                aria-pressed={draft.days.includes(day)}
                onClick={() =>
                  set({ days: draft.days.includes(day) ? draft.days.filter((d) => d !== day) : [...draft.days, day] })
                }
              >
                {DAYS[day].slice(0, 3)}
              </button>
            ))}
          </fieldset>
        )}
        {draft.repeat === "monthly" && draft.monthDay > 28 && (
          <p className="task-hint">In a shorter month it runs on the last day.</p>
        )}
        <div className="task-when">
          <div className="field">
            <span>Model pack</span>
            <Select
              label="Model pack"
              value={draft.pack}
              options={Object.values(PACKS).map((pack) => ({
                value: pack.id,
                label: pack.name,
                note: pack.description,
                locked: account && !account.packs.includes(pack.id) ? (pack.id === "code" ? "Pro" : "Plus") : undefined,
              }))}
              onChange={(pack) => set({ pack: pack as PackId })}
            />
          </div>
          <label className="field">
            <span>Credits for one run, at most</span>
            <input
              className="input"
              type="number"
              required
              min={1}
              max={500}
              value={draft.creditLimit || ""}
              onChange={(e) => set({ creditLimit: Number(e.target.value) })}
            />
          </label>
        </div>
        <label className="switch-row task-email">
          <span>
            Write a research report
            <small>Reads more pages and checks each citation. A higher credit limit lets it read more.</small>
          </span>
          <input type="checkbox" checked={draft.research} onChange={(e) => set({ research: e.target.checked })} />
        </label>
        {canEmail && (
          <label className="switch-row task-email">
            <span>Email me when a result is ready</span>
            <input type="checkbox" checked={draft.email} onChange={(e) => set({ email: e.target.checked })} />
          </label>
        )}
        <p className="task-hint">
          A task cannot ask you anything. Steps that need your approval, such as changing a connected app, are skipped.
        </p>
        {problem && (
          <p className="error" role="alert">
            {problem.text} {problem.upgrade && <Link href="/pricing">See plans</Link>}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="btn btn-dark" disabled={saving}>
            {saving && <LoaderCircle className="spin" size={15} />} {id ? "Save" : "Schedule"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
