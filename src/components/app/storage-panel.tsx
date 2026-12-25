"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { confirm } from "@/components/ui/confirm";
import { api, message } from "@/lib/client";

interface Status {
  available: boolean;
  connected: boolean;
  enabled: boolean;
  cloudName: string | null;
}

const RESULTS: Record<string, string> = {
  denied: "Cloudinary was not connected.",
  expired: "That connection request expired. Try again.",
  failed: "Cloudinary could not be connected. Try again.",
  unknown_cloud: "Cloudinary did not say which cloud you chose. Enter its name and connect again.",
};

export function StoragePanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [askName, setAskName] = useState(false);

  useEffect(() => {
    api<Status>("/api/integrations/cloudinary")
      .then(setStatus)
      .catch((error) => toast.error(message(error)));
    const result = new URLSearchParams(window.location.search).get("cloudinary");
    if (!result) return;
    window.history.replaceState(null, "", "/settings?section=storage");
    if (result === "connected") toast.success("Cloudinary connected. New files are saved there.");
    else {
      toast.error(RESULTS[result] ?? RESULTS.failed);
      setAskName(result === "unknown_cloud");
    }
  }, []);

  const change = (method: "PATCH" | "DELETE", body?: unknown) =>
    api<Status>("/api/integrations/cloudinary", { method, body })
      .then(setStatus)
      .catch((error) => toast.error(message(error)));

  if (!status) return null;
  if (!status.available && !status.connected) {
    return (
      <section className="panel">
        <h2>File storage</h2>
        <p className="muted">Images, video and audio are saved in Elixpo&apos;s private storage.</p>
      </section>
    );
  }
  return (
    <section className="panel">
      <h2>File storage</h2>
      {status.connected ? (
        <>
          <label className="switch-row" style={{ borderBottom: 0 }}>
            <span>
              <strong>Save new files to my Cloudinary</strong>
              <p>
                Connected to {status.cloudName}. Files saved earlier stay where they are. Files in your Cloudinary have
                unlisted links there: anyone who has the exact link can open the file.
              </p>
            </span>
            <input
              type="checkbox"
              checked={status.enabled}
              onChange={(event) => change("PATCH", { enabled: event.target.checked })}
            />
          </label>
          <div className="dialog-actions" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="btn btn-danger"
              onClick={async () => {
                const yes = await confirm({
                  title: "Disconnect your Cloudinary?",
                  text: "Files already there stay there and still open in your chats. To remove them, delete them in Cloudinary.",
                  action: "Disconnect",
                  danger: true,
                });
                if (yes) change("DELETE");
              }}
            >
              Disconnect
            </button>
          </div>
        </>
      ) : (
        <form action="/api/integrations/cloudinary/connect">
          <p className="muted">
            Images, video and audio are saved in Elixpo&apos;s private storage. Connect your own Cloudinary to keep new
            ones in your account instead. Text files and chats stay with Elixpo.
          </p>
          {askName && (
            <label className="field">
              <span>Cloud name</span>
              <input className="input" name="cloud_name" required pattern="[A-Za-z0-9][A-Za-z0-9_\-]*" />
            </label>
          )}
          <button type="submit" className="btn">
            Connect Cloudinary
          </button>
        </form>
      )}
    </section>
  );
}
