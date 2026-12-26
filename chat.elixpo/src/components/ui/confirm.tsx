"use client";

import { useEffect, useRef, useState } from "react";

interface Question {
  title: string;
  text?: string;
  /** What the button does, such as "Delete". */
  action: string;
  danger?: boolean;
}

let show: ((question: Question, answer: (yes: boolean) => void) => void) | null = null;

/** Asks before something that cannot be undone. Needs a ConfirmHost on the page. */
export const confirm = (question: Question) =>
  new Promise<boolean>((resolve) => (show ? show(question, resolve) : resolve(false)));

export function ConfirmHost() {
  const [question, setQuestion] = useState<Question | null>(null);
  const answer = useRef<(yes: boolean) => void>(() => {});
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    show = (next, resolve) => {
      answer.current = resolve;
      setQuestion(next);
      if (dialog.current) dialog.current.returnValue = "";
      dialog.current?.showModal();
    };
    return () => {
      show = null;
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      role="alertdialog"
      aria-label={question?.title}
      className="confirm"
      onClose={(event) => answer.current(event.currentTarget.returnValue === "yes")}
    >
      <form method="dialog" className="dialog-body">
        <h2>{question?.title}</h2>
        {question?.text && <p className="muted">{question.text}</p>}
        <div className="dialog-actions">
          <button type="submit" className="btn" value="">
            Cancel
          </button>
          <button type="submit" className={`btn ${question?.danger ? "btn-delete" : "btn-dark"}`} value="yes">
            {question?.action}
          </button>
        </div>
      </form>
    </dialog>
  );
}
