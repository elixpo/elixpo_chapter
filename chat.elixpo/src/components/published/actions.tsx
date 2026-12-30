"use client";

import { Check, Copy } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ApiError, api, message } from "@/lib/client";
import { REPORT_REASONS, type ReportReason } from "@/lib/publish/types";

/** Copies the page into the visitor's account. A signed-out visitor signs in first and comes back. */
export function CopyPage({ slug, className = "btn btn-dark" }: { slug: string; className?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const copy = async () => {
    setBusy(true);
    setError("");
    try {
      const { chat_id } = await api<{ chat_id: string }>(`/api/published/${slug}/copy`, { method: "POST" });
      router.push(`/chat/${chat_id}`);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 401) {
        window.location.href = `/api/auth/login?next=${encodeURIComponent(`/p/${slug}/copy`)}`;
        return;
      }
      setError(message(reason));
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className={className} disabled={busy} onClick={copy}>
        <Copy size={15} /> {busy ? "Copying" : "Make your own copy"}
      </button>
      {error && (
        <span className="error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

export function ReportForm({ slug, title }: { slug: string; title: string }) {
  const [state, setState] = useState<"open" | "busy" | "sent">("open");
  const [error, setError] = useState("");
  if (state === "sent") {
    return (
      <div className="report-done" role="status">
        <Check size={26} />
        <h1>Thank you</h1>
        <p className="muted">A person will look at “{title}”. If it breaks the rules, it is taken down.</p>
      </div>
    );
  }
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        setState("busy");
        setError("");
        try {
          await api(`/api/published/${slug}/report`, { body: { reason: form.get("reason"), note: form.get("note") } });
          setState("sent");
        } catch (reason) {
          setError(message(reason));
          setState("open");
        }
      }}
    >
      <h1>Report this page</h1>
      <p className="muted">“{title}” was made by someone using Elixpo Chat. Tell us what is wrong with it.</p>
      <fieldset className="report-reasons">
        <legend className="sr-only">What is wrong</legend>
        {(Object.keys(REPORT_REASONS) as ReportReason[]).map((reason) => (
          <label key={reason}>
            <input type="radio" name="reason" value={reason} required /> {REPORT_REASONS[reason]}
          </label>
        ))}
      </fieldset>
      <label className="field">
        <span>Details (optional)</span>
        <textarea className="input" name="note" rows={4} maxLength={2000} />
      </label>
      <p className="muted">We do not store who you are. For a legal request, write to hello@elixpo.com.</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button type="submit" className="btn btn-dark" disabled={state === "busy"}>
          {state === "busy" ? "Sending" : "Send report"}
        </button>
      </div>
    </form>
  );
}
