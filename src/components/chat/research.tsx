"use client";

import { Check, ListChecks, LoaderCircle, Pencil, Plus, Telescope, TriangleAlert, X } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import type { Part, ResearchPlan } from "@/lib/agent/events";
import { api, message } from "@/lib/client";

export interface ResearchStart {
  id: string;
  questions: string[];
  answer: string;
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A research plan to read, change and start. Starting is the first thing that costs more than a credit or two. */
export function PlanCard({ plan, onStart }: { plan: ResearchPlan; onStart?: (start: ResearchStart) => void }) {
  const [cancelled, setCancelled] = useState(false);
  const [started, setStarted] = useState(false);
  const [questions, setQuestions] = useState(plan.questions);
  const [editing, setEditing] = useState(false);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const label = useId();
  const kept = questions.map((q) => q.trim()).filter(Boolean);
  const credits = plan.cost.base + plan.cost.perQuestion * kept.length;
  const most = Math.ceil(credits * (1 + plan.margin));
  // A start that the server refuses leaves the plan waiting, with the edits still in place.
  const state = cancelled ? "cancelled" : started && !onStart ? "started" : plan.state;
  const waiting = state === "waiting";
  const canAct = waiting && Boolean(onStart);

  const cancel = async () => {
    setBusy(true);
    try {
      await api(`/api/research/${plan.id}`, { method: "DELETE" });
      setCancelled(true);
      setEditing(false);
    } catch (error) {
      toast.error(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="plan-card" aria-labelledby={label} data-state={state}>
      <header>
        <Telescope size={18} />
        <div>
          <h3 id={label}>{plan.title}</h3>
          <p className="muted">
            {waiting ? "Research plan" : state === "started" ? "Research plan, started" : "Research plan, cancelled"}
          </p>
        </div>
      </header>
      <ol>
        {(editing ? questions : kept).map((question, index) => (
          <li key={index}>
            {editing ? (
              <span className="plan-edit">
                <textarea
                  className="input"
                  rows={2}
                  maxLength={300}
                  aria-label={`Question ${index + 1}`}
                  value={question}
                  onChange={(event) =>
                    setQuestions(questions.map((q, i) => (i === index ? event.target.value.replace(/\n/g, " ") : q)))
                  }
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remove question ${index + 1}`}
                  disabled={questions.length === 1}
                  onClick={() => setQuestions(questions.filter((_, i) => i !== index))}
                >
                  <X size={16} />
                </button>
              </span>
            ) : (
              question
            )}
          </li>
        ))}
      </ol>
      {editing && questions.length < plan.max.questions && (
        <button type="button" className="btn btn-small" onClick={() => setQuestions([...questions, ""])}>
          <Plus size={14} /> Add a question
        </button>
      )}
      {plan.ask && (canAct || plan.answer) && (
        <div className="field">
          <span id={`${label}-ask`}>{plan.ask}</span>
          {canAct ? (
            <input
              className="input"
              maxLength={1000}
              aria-labelledby={`${label}-ask`}
              placeholder="Your answer (optional)"
              value={answer}
              onChange={(event) => setAnswer(event.target.value)}
            />
          ) : (
            <p>{plan.answer}</p>
          )}
        </div>
      )}
      {canAct && (
        <footer>
          <p>
            <strong>About {count(credits, "credit")}</strong>, and it stops by itself at {most}. Reads up to{" "}
            {count(plan.max.pages, "page")}.
          </p>
          <div className="dialog-actions">
            <button type="button" className="btn btn-small" disabled={busy} onClick={cancel}>
              Cancel
            </button>
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => setEditing(!editing)}>
              {editing ? <Check size={14} /> : <Pencil size={14} />} {editing ? "Done" : "Edit"}
            </button>
            <button
              type="button"
              className="btn btn-dark btn-small"
              disabled={busy || !kept.length}
              onClick={() => {
                setQuestions(kept);
                setEditing(false);
                setStarted(true);
                onStart?.({ id: plan.id, questions: kept, answer: answer.trim() });
              }}
            >
              Start
            </button>
          </div>
        </footer>
      )}
    </section>
  );
}

type ToolPart = Extract<Part, { type: "tool" }>;
export const isResearch = (step: Part): step is ToolPart => step.type === "tool" && step.name.startsWith("research_");

const NAMES: Record<string, string> = {
  research_gaps: "Looked for what is missing",
  research_write: "Wrote the report",
  research_check: "Checked each citation against its page",
};
const NOW: Record<string, string> = {
  research_gaps: "Looking for what is missing",
  research_write: "Writing the report",
  research_check: "Checking each citation against its page",
};

/** The questions and stages of a run, kept open while it works. */
export function ResearchSteps({ steps, live }: { steps: ToolPart[]; live: boolean }) {
  const done = steps.filter((step) => step.state === "done").length;
  return (
    <details className="steps research-steps" open={live || undefined}>
      <summary>
        {live ? <LoaderCircle className="spin" size={16} /> : <ListChecks size={16} />}
        <span style={{ flex: 1 }}>
          {live ? "Researching" : done ? `Research, ${count(done, "step")}` : "Research, not finished"}
        </span>
      </summary>
      <ol>
        {steps.map((step) => {
          const running = step.state === "running";
          const name = step.name === "research_question" ? step.detail : (running ? NOW : NAMES)[step.name];
          return (
            <li key={step.id}>
              {running ? (
                <LoaderCircle className={live ? "spin" : ""} size={15} />
              ) : step.state === "failed" ? (
                <TriangleAlert size={15} />
              ) : (
                <Check size={15} />
              )}
              <div>
                {name}
                {step.note && <p>{step.note}</p>}
                {step.sources?.length ? (
                  <div className="sources">
                    {step.sources.map((source) => (
                      <a
                        key={source.url}
                        href={source.url}
                        title={source.title}
                        target="_blank"
                        rel="noreferrer noopener nofollow"
                      >
                        {new URL(source.url).hostname.replace(/^www\./, "")}
                      </a>
                    ))}
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </details>
  );
}
