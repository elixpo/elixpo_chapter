"use client";

import { BookMarked, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useState } from "react";
import type { Part } from "@/lib/agent/events";
import { api } from "@/lib/client";
import { type SkillCard, type SkillRef, skillTitle } from "@/lib/skills/types";

const TYPED = /^\/([\w-]*)$/;

/**
 * Typing "/" in an empty message box lists the skills that are on here. The box
 * keeps the focus; the arrow keys move the highlight.
 */
export function useSkillMenu(text: string, setText: (text: string) => void, projectId?: string) {
  const [skill, setSkill] = useState<SkillRef | null>(null);
  const [skills, setSkills] = useState<SkillCard[] | null>(null);
  const [at, setAt] = useState(0);
  const [closedFor, setClosedFor] = useState("");
  const id = useId();
  const typed = TYPED.exec(text)?.[1]?.toLowerCase();
  const open = typed !== undefined && closedFor !== text;

  useEffect(() => {
    if (!open) return;
    api<{ skills: SkillCard[] }>(`/api/skills?active=1${projectId ? `&project=${projectId}` : ""}`)
      .then((data) => setSkills(data.skills))
      .catch(() => setSkills((current) => current ?? []));
  }, [open, projectId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search starts at the top
  useEffect(() => setAt(0), [typed]);

  const shown = open && skills ? skills.filter((s) => s.name.includes(typed)) : [];
  const choose = (chosen: SkillCard) => {
    setSkill({ id: chosen.id, name: chosen.name });
    setText("");
  };
  /** Returns true when the menu used the key. */
  const onKeyDown = (event: React.KeyboardEvent): boolean => {
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === "Escape") setClosedFor(text);
    else if (!shown.length) return false;
    else if (event.key === "ArrowDown") setAt((at + 1) % shown.length);
    else if (event.key === "ArrowUp") setAt((at - 1 + shown.length) % shown.length);
    else if (event.key === "Enter" || event.key === "Tab") choose(shown[at] ?? shown[0]);
    else return false;
    event.preventDefault();
    return true;
  };

  const active = shown[at];
  return {
    skill,
    clear: () => setSkill(null),
    onKeyDown,
    /** For the message box, so the highlight is read out. */
    aria: open
      ? { "aria-controls": id, "aria-activedescendant": active ? `${id}-${active.id}` : undefined }
      : ({} as Record<string, never>),
    menu: open && skills && (
      <div className="skill-menu">
        {shown.length > 0 && (
          <div id={id} role="listbox" aria-label="Skills">
            {shown.map((item, index) => (
              <button
                type="button"
                role="option"
                tabIndex={-1}
                key={item.id}
                id={`${id}-${item.id}`}
                aria-selected={index === at}
                ref={(element) => {
                  if (index === at) element?.scrollIntoView({ block: "nearest" });
                }}
                onMouseMove={() => setAt(index)}
                // The box must keep the focus.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(item)}
              >
                <BookMarked size={17} />
                <span>
                  <strong>{item.title}</strong>
                  <small>{item.description}</small>
                </span>
              </button>
            ))}
          </div>
        )}
        <p>
          {!shown.length && <span>{skills.length ? "No skill of that name is on." : "No skills are on yet."} </span>}
          <Link href="/skills">{skills.length ? "Manage skills" : "Choose some"}</Link>
        </p>
      </div>
    ),
    chip: skill && (
      <button type="button" className="focus-chip" title="Remove" onClick={() => setSkill(null)}>
        <BookMarked size={15} /> {skillTitle(skill.name)} <X size={13} />
      </button>
    ),
  };
}

/** Names the skills a reply used, so it shows even when the steps are folded. */
export function SkillsUsed({ parts }: { parts: Part[] }) {
  const names = new Set(
    parts.flatMap((part) => {
      if (part.type === "skill") return [skillTitle(part.skill.name)];
      return part.type === "tool" && part.name === "load_skill" && part.state === "done" ? [part.detail] : [];
    }),
  );
  if (!names.size) return null;
  return (
    <p className="skill-used">
      <BookMarked size={13} /> {names.size === 1 ? "Skill" : "Skills"}: {[...names].join(", ")}
    </p>
  );
}
