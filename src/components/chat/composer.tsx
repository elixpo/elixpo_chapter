"use client";

import { ArrowUp, FileText, LoaderCircle, Mic, Paperclip, Square, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAccount } from "@/components/app/app-shell";
import type { AssetRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";
import { isPackId, PACKS, type PackId } from "@/lib/models/packs";
import { assetUrl } from "./asset";

export async function uploadFile(file: File, projectId?: string): Promise<AssetRef> {
  const form = new FormData();
  form.set("file", file);
  if (projectId) form.set("project_id", projectId);
  return (await api<{ asset: AssetRef }>("/api/assets", { body: form })).asset;
}

export function Composer({
  running,
  initialText = "",
  pack,
  onPack,
  onSend,
  onStop,
}: {
  running: boolean;
  initialText?: string;
  pack: PackId;
  onPack: (pack: PackId) => void;
  onSend: (text: string, attachments: AssetRef[]) => void;
  onStop: () => void;
}) {
  const account = useAccount();
  const [text, setText] = useState(initialText);
  const [files, setFiles] = useState<AssetRef[]>([]);
  const [uploading, setUploading] = useState(0);
  const [drag, setDrag] = useState(false);
  const [recording, setRecording] = useState<"off" | "on" | "busy">("off");
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const recorder = useRef<MediaRecorder | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text
  useEffect(() => {
    const element = area.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);

  // Releases the microphone if the page goes away mid-recording.
  useEffect(
    () => () => {
      for (const track of recorder.current?.stream.getTracks() ?? []) track.stop();
    },
    [],
  );

  const attach = async (list: Iterable<File>) => {
    const chosen = [...list].slice(0, 10 - files.length);
    setUploading((n) => n + chosen.length);
    await Promise.all(
      chosen.map(async (file) => {
        try {
          const asset = await uploadFile(file);
          setFiles((current) => [...current, asset]);
        } catch (error) {
          toast.error(`${file.name}: ${message(error)}`);
        } finally {
          setUploading((n) => n - 1);
        }
      }),
    );
  };

  const dictate = async () => {
    if (recording === "on") {
      recorder.current?.stop();
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      toast.error("Allow microphone access in your browser to dictate.");
      return;
    }
    const media = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    const started = Date.now();
    recorder.current = media;
    media.ondataavailable = (event) => chunks.push(event.data);
    media.onstop = async () => {
      for (const track of stream.getTracks()) track.stop();
      setRecording("busy");
      try {
        const type = media.mimeType.split(";")[0] || "audio/webm";
        const form = new FormData();
        form.set("file", new File(chunks, `dictation.${type.split("/")[1]}`, { type }));
        form.set("seconds", String(Math.ceil((Date.now() - started) / 1000)));
        const result = await api<{ text: string }>("/api/transcribe", { body: form });
        setText((current) => `${current}${current && !current.endsWith(" ") ? " " : ""}${result.text.trim()}`);
        area.current?.focus();
      } catch (error) {
        toast.error(message(error));
      } finally {
        setRecording("off");
      }
    };
    media.start();
    setRecording("on");
  };

  const ready = (text.trim() || files.length) && !uploading && !running;
  const submit = () => {
    if (!ready) return;
    onSend(text.trim(), files);
    setText("");
    setFiles([]);
  };
  const locked = account && !account.packs.includes(pack);

  return (
    <div className="composer-wrap">
      <form
        className="composer"
        data-drag={drag}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDrag(false);
          attach(event.dataTransfer.files);
        }}
      >
        {(files.length > 0 || uploading > 0) && (
          <div className="composer-files">
            {files.map((file) => (
              <span className="attachment" key={file.id}>
                {file.kind === "image" ? <img src={assetUrl(file.id)} alt="" /> : <FileText size={16} />}
                <span>{file.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  onClick={() => setFiles((all) => all.filter((f) => f.id !== file.id))}
                >
                  <X size={14} />
                </button>
              </span>
            ))}
            {uploading > 0 && (
              <span className="attachment" role="status">
                <LoaderCircle className="spin" size={16} /> <span>Uploading</span>
              </span>
            )}
          </div>
        )}
        <textarea
          ref={area}
          rows={1}
          autoFocus
          aria-label="Message"
          placeholder={recording === "on" ? "Listening" : "Ask anything, or describe something to make"}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onPaste={(event) => {
            if (event.clipboardData.files.length) {
              event.preventDefault();
              attach(event.clipboardData.files);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <div className="composer-bar">
          <div>
            <button
              type="button"
              className="icon-btn"
              aria-label="Attach files"
              title="Attach files"
              onClick={() => picker.current?.click()}
            >
              <Paperclip size={18} />
            </button>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                if (event.target.files) attach([...event.target.files]);
                event.target.value = "";
              }}
            />
            <select
              aria-label="Model pack"
              title={PACKS[pack].description}
              value={pack}
              onChange={(event) => isPackId(event.target.value) && onPack(event.target.value)}
            >
              {Object.values(PACKS).map((option) => (
                <option
                  key={option.id}
                  value={option.id}
                  disabled={account ? !account.packs.includes(option.id) : false}
                >
                  {option.name}
                  {account && !account.packs.includes(option.id) ? " (Pro)" : ""}
                </option>
              ))}
            </select>
          </div>
          <div>
            <button
              type="button"
              className="icon-btn"
              aria-label={recording === "on" ? "Finish dictation" : "Dictate"}
              title="Dictate"
              aria-pressed={recording === "on"}
              disabled={recording === "busy"}
              onClick={dictate}
            >
              {recording === "busy" ? (
                <LoaderCircle className="spin" size={18} />
              ) : recording === "on" ? (
                <Square size={16} />
              ) : (
                <Mic size={18} />
              )}
            </button>
            {running ? (
              <button type="button" className="send" aria-label="Stop" title="Stop" onClick={onStop}>
                <Square size={15} fill="currentColor" />
              </button>
            ) : (
              <button type="submit" className="send" aria-label="Send" title="Send" disabled={!ready}>
                <ArrowUp size={19} />
              </button>
            )}
          </div>
        </div>
      </form>
      <p className="composer-note">
        {locked ? (
          <>
            {PACKS[pack].name} needs a paid plan. <Link href="/pricing">See plans</Link>
          </>
        ) : (
          "Replies can be wrong. Check anything important."
        )}
      </p>
    </div>
  );
}
