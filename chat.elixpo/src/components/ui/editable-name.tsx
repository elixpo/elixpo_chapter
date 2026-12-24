"use client";

import { Pencil } from "lucide-react";
import { useState } from "react";

/** A small text field that saves on Enter or when left, and cancels on Escape. */
export function NameInput({
  value,
  label,
  max = 120,
  onSave,
  onDone,
}: {
  value: string;
  label: string;
  max?: number;
  onSave: (name: string) => void;
  onDone: () => void;
}) {
  const finish = (next: string | null) => {
    const name = next?.trim();
    if (name && name !== value) onSave(name);
    onDone();
  };
  return (
    <input
      className="name-input"
      aria-label={label}
      defaultValue={value}
      maxLength={max}
      autoFocus
      onFocus={(event) => event.target.select()}
      onBlur={(event) => finish(event.target.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          event.stopPropagation();
          event.currentTarget.value = value;
          event.currentTarget.blur();
        }
      }}
    />
  );
}

/** A name that turns into a field when pressed. */
export function EditableName({
  value,
  label,
  max,
  onSave,
}: {
  value: string;
  label: string;
  max?: number;
  onSave: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return <NameInput value={value} label={label} max={max} onSave={onSave} onDone={() => setEditing(false)} />;
  }
  return (
    <button type="button" className="name-button" title={label} onClick={() => setEditing(true)}>
      <span>{value}</span>
      <Pencil size={14} aria-hidden="true" />
    </button>
  );
}
