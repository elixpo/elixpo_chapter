"use client";

import {
  AppWindow,
  ArrowUp,
  AudioLines,
  BookMarked,
  FileText,
  Globe,
  ImageIcon,
  Images,
  LoaderCircle,
  Mic,
  NotebookPen,
  Paperclip,
  Plug,
  Plus,
  Square,
  Video,
  X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAccount } from "@/components/app/app-shell";
import { Menu, MenuItem, MenuLabel, MenuLine } from "@/components/ui/menu";
import type { AssetRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";
import { FOCUSES, type Focus } from "@/lib/models/packs";
import type { SkillRef } from "@/lib/skills/types";
import { assetUrl } from "./asset";
import { LibraryPicker } from "./library-picker";
import { type ModelChoice, ModelPicker } from "./model-picker";
import { useSkillMenu } from "./skill-menu";
import { uploadFile } from "./upload";

export { uploadFile };

const FOCUS_MENU: Record<Focus, { icon: typeof Globe; note: string }> = {
  research: { icon: Globe, note: "Plans first, then writes a checked report" },
  image: { icon: ImageIcon, note: "Draw or edit a picture" },
  video: { icon: Video, note: "A clip of up to 10 seconds" },
  document: { icon: NotebookPen, note: "Opens beside the chat" },
  app: { icon: AppWindow, note: "A small page you can use here" },
};

const MAX_FILES = 10;
/** A paste longer than this becomes an attachment, so the message stays readable. */
const LONG_PASTE = { characters: 4000, lines: 60 };
const isLong = (text: string) => text.length > LONG_PASTE.characters || text.split("\n").length > LONG_PASTE.lines;

/** Leaves a file for the next message box that opens. Library uses it for "Use in chat". */
export const carryToChat = (asset: AssetRef) => sessionStorage.setItem("attach", JSON.stringify(asset));

export function Composer({
  running,
  initialText = "",
  projectId,
  choice,
  onChoice,
  onSend,
  onStop,
  onCall,
}: {
  running: boolean;
  initialText?: string;
  projectId?: string;
  choice: ModelChoice;
  onChoice: (change: Partial<ModelChoice>) => void;
  onSend: (text: string, attachments: AssetRef[], focus?: Focus, uploads?: string[], skill?: SkillRef) => void;
  onStop: () => void;
  /** Left out where a call cannot be started. */
  onCall?: () => void;
}) {
  const account = useAccount();
  const router = useRouter();
  const [text, setText] = useState(initialText);
  const [files, setFiles] = useState<AssetRef[]>([]);
  /** The text of pasted attachments, so they can be put back in the box. */
  const [pasted, setPasted] = useState<Record<string, string>>({});
  const [focus, setFocus] = useState<Focus | null>(null);
  /** Files uploaded here, as opposed to taken from the library. */
  const uploaded = useRef(new Set<string>());
  const [library, setLibrary] = useState(false);
  const [uploading, setUploading] = useState(0);
  /** What is happening to each file that is still being read, by name. */
  const [steps, setSteps] = useState<Record<string, string>>({});
  const [drag, setDrag] = useState(false);
  const [recording, setRecording] = useState<"off" | "on" | "busy">("off");
  const skills = useSkillMenu(text, setText, projectId);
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

  useEffect(() => {
    const carried = sessionStorage.getItem("attach");
    if (!carried) return;
    sessionStorage.removeItem("attach");
    setFiles([JSON.parse(carried)]);
  }, []);

  // Releases the microphone if the page goes away mid-recording.
  useEffect(
    () => () => {
      for (const track of recorder.current?.stream.getTracks() ?? []) track.stop();
    },
    [],
  );

  const attach = async (list: Iterable<File>) => {
    const chosen = [...list].slice(0, MAX_FILES - files.length);
    setUploading((n) => n + chosen.length);
    if (chosen.length < [...list].length) toast.error(`A message can have ${MAX_FILES} attachments.`);
    await Promise.all(
      chosen.map(async (file) => {
        try {
          const asset = await uploadFile(file, undefined, (label) =>
            setSteps((all) => ({ ...all, [file.name]: label })),
          );
          uploaded.current.add(asset.id);
          setFiles((current) => [...current, asset]);
        } catch (error) {
          toast.error(`${file.name}: ${message(error)}`);
        } finally {
          setUploading((n) => n - 1);
          setSteps(({ [file.name]: _, ...rest }) => rest);
        }
      }),
    );
  };

  const attachPaste = async (body: string) => {
    setUploading((n) => n + 1);
    try {
      const asset = await uploadFile(new File([body], "Pasted text.txt", { type: "text/plain" }));
      uploaded.current.add(asset.id);
      setPasted((all) => ({ ...all, [asset.id]: body }));
      setFiles((current) => [...current, asset]);
    } catch {
      // Nothing is lost: the text goes in the box as an ordinary paste would.
      setText((current) => current + body);
    } finally {
      setUploading((n) => n - 1);
    }
  };
  const remove = (id: string) => setFiles((all) => all.filter((f) => f.id !== id));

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
    onSend(
      text.trim(),
      files,
      focus ?? undefined,
      files.flatMap((file) => (uploaded.current.has(file.id) ? [file.id] : [])),
      skills.skill ?? undefined,
    );
    skills.clear();
    setFocus(null);
    setText("");
    setFiles([]);
  };
  const FocusIcon = focus && FOCUS_MENU[focus].icon;

  return (
    <div className="composer-wrap">
      {skills.menu}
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
                {file.kind === "image" ? <img src={assetUrl(file.id)} alt="" /> : <FileText size={18} />}
                <span>
                  {file.name}
                  {pasted[file.id] && (
                    <button
                      type="button"
                      className="attachment-note"
                      onClick={() => {
                        setText((current) => (current ? `${current}\n${pasted[file.id]}` : pasted[file.id]));
                        remove(file.id);
                      }}
                    >
                      {pasted[file.id].split("\n").length.toLocaleString()} lines. Put back in the message
                    </button>
                  )}
                </span>
                <button type="button" aria-label={`Remove ${file.name}`} onClick={() => remove(file.id)}>
                  <X size={14} />
                </button>
              </span>
            ))}
            {Object.entries(steps).map(([name, label]) => (
              <span className="attachment attachment-step" key={name} role="status">
                <LoaderCircle className="spin" size={16} />
                <span>
                  {name}
                  <small>{label}</small>
                </span>
              </span>
            ))}
            {uploading > Object.keys(steps).length && (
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
              return;
            }
            const body = event.clipboardData.getData("text/plain");
            if (isLong(body) && files.length < MAX_FILES) {
              event.preventDefault();
              attachPaste(body);
            }
          }}
          {...skills.aria}
          onKeyDown={(event) => {
            if (skills.onKeyDown(event)) return;
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <div className="composer-bar">
          <div>
            <Menu className="icon-btn" label="Add" trigger={<Plus size={20} />}>
              <MenuItem
                icon={<Paperclip size={17} />}
                note="PDF, Word, Excel, PowerPoint, pictures, sound, text"
                onSelect={() => picker.current?.click()}
              >
                Files from this device
              </MenuItem>
              <MenuItem
                icon={<Images size={17} />}
                note="Something you made or attached before"
                onSelect={() => setLibrary(true)}
              >
                From your library
              </MenuItem>
              <MenuItem
                icon={<BookMarked size={17} />}
                note="Type / to use one"
                onSelect={() => router.push("/skills")}
              >
                Skills
              </MenuItem>
              <MenuItem
                icon={<Plug size={17} />}
                note="LixBlogs, LixSketch and others"
                onSelect={() => router.push("/settings?section=connectors")}
              >
                Connected apps
              </MenuItem>
              <MenuLine />
              <MenuLabel>What to make</MenuLabel>
              {(Object.keys(FOCUSES) as Focus[]).map((id) => {
                const { icon: Icon, note } = FOCUS_MENU[id];
                return (
                  <MenuItem
                    key={id}
                    icon={<Icon size={17} />}
                    note={note}
                    checked={focus === id}
                    locked={id === "video" && account && !account.video ? "Pro" : undefined}
                    onSelect={() => {
                      setFocus(focus === id ? null : id);
                      area.current?.focus();
                    }}
                  >
                    {FOCUSES[id].name}
                  </MenuItem>
                );
              })}
            </Menu>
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
            {skills.chip}
            {FocusIcon && focus && (
              <button type="button" className="focus-chip" title="Remove" onClick={() => setFocus(null)}>
                <FocusIcon size={15} /> {FOCUSES[focus].name} <X size={13} />
              </button>
            )}
          </div>
          <div>
            <ModelPicker choice={choice} onChange={onChoice} />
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
            ) : onCall && !text.trim() && !files.length && !uploading && recording === "off" ? (
              <button type="button" className="send" aria-label="Talk to Lumi" title="Talk to Lumi" onClick={onCall}>
                <AudioLines size={19} />
              </button>
            ) : (
              <button type="submit" className="send" aria-label="Send" title="Send" disabled={!ready}>
                <ArrowUp size={19} />
              </button>
            )}
          </div>
        </div>
      </form>
      <p className="composer-note">Replies can be wrong. Check anything important.</p>
      {library && (
        <LibraryPicker
          chosen={files}
          room={MAX_FILES - files.length}
          onAdd={(assets) => setFiles((current) => [...current, ...assets])}
          onClose={() => setLibrary(false)}
        />
      )}
    </div>
  );
}
