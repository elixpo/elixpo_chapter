"use client";

import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useAccount } from "@/components/app/app-shell";
import { lockFor, type ModelChoice } from "@/components/chat/model-picker";
import { Select } from "@/components/ui/menu";
import { api, message } from "@/lib/client";
import type { Status } from "@/lib/code/sessions";
import { CHAT_MODELS, isPackId, PACKS } from "@/lib/models/packs";

const STATUS: Record<Status, { name: string; note: string }> = {
  starting: { name: "Starting", note: "The sandbox is being set up." },
  working: { name: "Working", note: "Crumb is working on your request. You can close this page." },
  waiting: { name: "Ready", note: "Crumb is done and waits for your next request." },
  asleep: { name: "Asleep", note: "The sandbox is paused and costs nothing. Your next request wakes it." },
  ended: { name: "Ended", note: "The sandbox is gone. The changes can still be downloaded." },
};

export const StatusTag = ({ status }: { status: Status }) => (
  <span className="code-status" data-status={status} title={STATUS[status].note}>
    <i aria-hidden="true" /> {STATUS[status].name}
  </span>
);

export const Counts = ({ added, removed }: { added: number; removed: number }) => (
  <span className="code-counts">
    <b className="code-added">+{added.toLocaleString()}</b> <b className="code-removed">-{removed.toLocaleString()}</b>
  </span>
);

export const totals = (files: { added: number | null; removed: number | null }[]) => ({
  added: files.reduce((sum, file) => sum + (file.added ?? 0), 0),
  removed: files.reduce((sum, file) => sum + (file.removed ?? 0), 0),
});

/** The models of the chat, without the thinking levels, which Crumb does not take. */
export function CodeModel({
  choice,
  onChange,
}: {
  choice: ModelChoice;
  onChange: (change: Partial<ModelChoice>) => void;
}) {
  const account = useAccount();
  return (
    <Select
      label="Model"
      className="picker"
      align="end"
      value={choice.model || choice.pack}
      onChange={(value) => {
        const model = CHAT_MODELS.find((item) => item.id === value);
        if (model) onChange({ model: model.id, pack: model.pack });
        else if (isPackId(value)) onChange({ model: "", pack: value });
      }}
      options={[
        ...Object.values(PACKS).map((pack) => ({
          value: pack.id,
          label: pack.name,
          note: pack.id === "code" ? "Made for programming" : pack.description,
          group: "Let Elixpo choose",
          locked: lockFor(account, pack.id),
        })),
        ...CHAT_MODELS.map((model) => ({
          value: model.id,
          label: model.name,
          note: model.note,
          group: "Pick a model",
          locked: lockFor(account, model.pack),
        })),
      ]}
    />
  );
}

/** Takes a GitHub token, which is needed for private code and pull requests. */
export function GithubConnect({ onDone, onCancel }: { onDone: (login: string) => void; onCancel: () => void }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        // Not the form around this one.
        event.stopPropagation();
        setBusy(true);
        try {
          const { login } = await api<{ login: string }>("/api/code/github", { method: "PUT", body: { token } });
          toast.success(`Connected as ${login}`);
          onDone(login);
        } catch (error) {
          toast.error(message(error));
          setBusy(false);
        }
      }}
    >
      <p className="muted">
        Make a token that can reach only the repositories you choose. Give it two permissions, both read and write:
        Contents, and Pull requests.
      </p>
      <p>
        <a
          className="btn btn-small"
          href="https://github.com/settings/personal-access-tokens/new"
          target="_blank"
          rel="noreferrer noopener"
        >
          <ExternalLink size={14} /> Make a token on GitHub
        </a>
      </p>
      <label className="field">
        <span>Token</span>
        <input
          className="input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="github_pat_..."
          required
          value={token}
          onChange={(event) => setToken(event.target.value)}
        />
      </label>
      <p className="muted code-small">It is stored encrypted. Crumb and the sandbox never get it.</p>
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn-dark" disabled={busy || !token.trim()}>
          Connect
        </button>
      </div>
    </form>
  );
}
