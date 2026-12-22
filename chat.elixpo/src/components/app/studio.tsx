"use client";

import { ImagePlus, LoaderCircle, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AssetFigure, assetUrl } from "@/components/chat/asset";
import { uploadFile } from "@/components/chat/composer";
import type { AssetRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";
import type { CatalogModel } from "@/lib/models/catalog";
import { BLUEPRINTS, type Blueprint, CATEGORIES, STYLE_PRESETS } from "@/lib/studio/blueprints";
import { useAccount } from "./app-shell";

type Mode = "image" | "video" | "speech" | "music";
const MODES: { id: Mode; label: string; prompt: string }[] = [
  { id: "image", label: "Image", prompt: "Describe the picture" },
  { id: "video", label: "Video", prompt: "Describe the shot and how it moves" },
  { id: "speech", label: "Speech", prompt: "Write the words to say" },
  { id: "music", label: "Music", prompt: "Describe the mood, tempo and instruments" },
];

/** Models that can do this job, judged by what the catalogue says they take and return. */
function modelsFor(models: CatalogModel[], mode: Mode, editing: boolean) {
  return models.filter((m) => {
    if (m.health === "down") return false;
    if (mode === "image") return m.category === "image" && (!editing || m.input.includes("image"));
    if (mode === "video") return m.category === "video" && (!editing || m.input.includes("image"));
    if (m.category !== "audio" || !m.output.includes("audio")) return false;
    return mode === "speech"
      ? m.voices.length > 0
      : m.voices.length === 0 && /music|lyria|song/i.test(`${m.id} ${m.description}`);
  });
}

/** `start` comes from the address, for example /studio?mode=video. */
export function Studio({ start }: { start?: string }) {
  const account = useAccount();
  const [mode, setMode] = useState<Mode>(() => MODES.find((m) => m.id === start)?.id ?? "image");
  const [blueprint, setBlueprint] = useState<Blueprint | null>(null);
  const [category, setCategory] = useState("All");
  const [prompt, setPrompt] = useState("");
  const [style, setStyle] = useState<string | null>(null);
  const [aspect, setAspect] = useState("square");
  const [seconds, setSeconds] = useState(mode === "music" ? 30 : 5);
  const [model, setModel] = useState("");
  const [voice, setVoice] = useState("");
  const [references, setReferences] = useState<AssetRef[]>([]);
  const [models, setModels] = useState<CatalogModel[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ asset: AssetRef; model: string | null; credits: number } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const top = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api<{ models: CatalogModel[] }>("/api/models")
      .then((data) => setModels(data.models))
      .catch(() => {});
  }, []);

  const choices = modelsFor(models, mode, references.length > 0);
  const voices = models.find((m) => m.id === model)?.voices ?? [];
  const step = (id: string) => blueprint?.steps.find((s) => s.id === id);
  const missing =
    (step("reference")?.required && !references.length) ||
    (step("style")?.required && !style) ||
    ((!blueprint || step("prompt")?.required) && !prompt.trim());

  const switchMode = (next: Mode) => {
    setMode(next);
    setBlueprint(null);
    setModel("");
    setVoice("");
    setSeconds(next === "music" ? 30 : 5);
    if (next === "speech" || next === "music") setReferences([]);
  };
  const pick = (next: Blueprint) => {
    switchMode(next.type);
    setBlueprint(next);
    setPrompt("");
    top.current?.scrollIntoView({ block: "start" });
  };

  const make = async (event: React.FormEvent) => {
    event.preventDefault();
    if (missing || busy) return;
    setBusy(true);
    const label = STYLE_PRESETS.find((s) => s.id === style)?.label;
    const visual = mode === "image" || mode === "video";
    const full = [blueprint?.instruction, prompt.trim(), visual && label ? `Art style: ${label}.` : ""]
      .filter(Boolean)
      .join("\n");
    try {
      setResult(
        await api("/api/studio", {
          body: {
            mode,
            prompt: full,
            model: model || undefined,
            voice: voice || undefined,
            aspect,
            seconds,
            references: references.map((r) => r.id),
          },
        }),
      );
    } catch (error) {
      toast.error(message(error));
    } finally {
      setBusy(false);
    }
  };

  const current = MODES.find((m) => m.id === mode) ?? MODES[0];
  const visual = mode === "image" || mode === "video";
  const videoLocked = mode === "video" && account && !account.video;

  return (
    <div className="app-page" ref={top}>
      <header className="toolbar">
        <h1 style={{ margin: 0 }}>Studio</h1>
        <div className="segmented" role="group" aria-label="What to make">
          {MODES.map((m) => (
            <button type="button" key={m.id} aria-pressed={mode === m.id} onClick={() => switchMode(m.id)}>
              {m.label}
            </button>
          ))}
        </div>
      </header>
      <div className="studio">
        <form className="panel studio-form" onSubmit={make}>
          {blueprint && (
            <div className="toolbar" style={{ margin: "0 0 1rem", flexWrap: "nowrap" }}>
              <strong>{blueprint.title}</strong>
              <button
                type="button"
                className="icon-btn"
                aria-label="Leave this recipe"
                onClick={() => setBlueprint(null)}
              >
                <X size={16} />
              </button>
            </div>
          )}
          {visual && (!blueprint || step("reference")) && (
            <div className="field">
              <span>{step("reference")?.label ?? "Reference images (optional)"}</span>
              <div className="composer-files" style={{ padding: 0 }}>
                {references.map((ref) => (
                  <span className="attachment" key={ref.id}>
                    <img src={assetUrl(ref.id)} alt="" />
                    <span>{ref.name}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${ref.name}`}
                      onClick={() => setReferences((all) => all.filter((r) => r.id !== ref.id))}
                    >
                      <X size={14} />
                    </button>
                  </span>
                ))}
                {references.length < (mode === "video" ? 1 : 4) && (
                  <button type="button" className="btn btn-small" onClick={() => picker.current?.click()}>
                    <ImagePlus size={15} /> Add image
                  </button>
                )}
              </div>
              <input
                ref={picker}
                type="file"
                accept="image/*"
                hidden
                onChange={async (event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  try {
                    const asset = await uploadFile(file);
                    setReferences((all) => [...all, asset]);
                    setModel("");
                  } catch (error) {
                    toast.error(message(error));
                  }
                }}
              />
            </div>
          )}
          {(!blueprint || step("prompt")) && (
            <label className="field">
              <span>{step("prompt")?.label ?? current.prompt}</span>
              <textarea
                className="input"
                rows={5}
                maxLength={4000}
                placeholder={step("prompt")?.hint}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </label>
          )}
          {visual && (!blueprint || step("style")) && (
            <div className="field">
              <span>Style{blueprint ? "" : " (optional)"}</span>
              <div className="style-row">
                {STYLE_PRESETS.map((preset) => (
                  <button
                    type="button"
                    key={preset.id}
                    aria-pressed={style === preset.id}
                    onClick={() => setStyle(style === preset.id ? null : preset.id)}
                  >
                    <img src={preset.image} alt="" loading="lazy" />
                    <span>{preset.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {visual && !(mode === "image" && references.length) && (
            <div className="field">
              <span>Shape</span>
              <div className="segmented" role="group" aria-label="Shape">
                {["square", "landscape", "portrait"].map((name) => (
                  <button type="button" key={name} aria-pressed={aspect === name} onClick={() => setAspect(name)}>
                    {name[0].toUpperCase() + name.slice(1)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {(mode === "video" || mode === "music") && (
            <label className="field">
              <span>Length: {seconds} seconds</span>
              <input
                type="range"
                min={mode === "video" ? 2 : 10}
                max={mode === "video" ? 10 : 60}
                step={mode === "video" ? 1 : 5}
                value={seconds}
                onChange={(e) => setSeconds(Number(e.target.value))}
              />
            </label>
          )}
          <label className="field">
            <span>Model</span>
            <select
              className="input"
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                setVoice("");
              }}
            >
              <option value="">Automatic</option>
              {choices.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </select>
          </label>
          {mode === "speech" && voices.length > 0 && (
            <label className="field">
              <span>Voice</span>
              <select className="input" value={voice} onChange={(e) => setVoice(e.target.value)}>
                <option value="">Default</option>
                {voices.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
          )}
          {videoLocked ? (
            <Link className="btn btn-dark" href="/pricing" style={{ width: "100%" }}>
              Video needs Pro or Max
            </Link>
          ) : (
            <button
              type="submit"
              className="btn btn-dark"
              style={{ width: "100%" }}
              disabled={Boolean(missing) || busy}
            >
              {busy ? "Making it" : `Make ${mode === "speech" ? "recording" : mode}`}
            </button>
          )}
        </form>
        <div>
          <div className="studio-stage" aria-live="polite" aria-busy={busy}>
            {busy ? (
              <p className="working">
                <LoaderCircle className="spin" size={18} />{" "}
                {mode === "video" ? "Making your video. This can take a few minutes." : "Making it"}
              </p>
            ) : result ? (
              <div>
                <AssetFigure asset={result.asset} />
                <p className="meta" style={{ margin: "0.6rem 0 0" }}>
                  {result.model} · {result.credits} {result.credits === 1 ? "credit" : "credits"}
                </p>
              </div>
            ) : (
              <p className="muted">Your result will appear here and in your library.</p>
            )}
          </div>
          <div className="toolbar" style={{ margin: "2.5rem 0 1.2rem" }}>
            <h2 style={{ margin: 0, letterSpacing: "-0.04em" }}>Recipes</h2>
            <select
              className="input"
              style={{ width: "auto" }}
              aria-label="Recipe category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              {CATEGORIES.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </div>
          <div className="card-grid">
            {BLUEPRINTS.filter((b) => category === "All" || b.category === category).map((item) => (
              <button type="button" className="card" key={item.id} onClick={() => pick(item)}>
                <img className="card-media" src={item.cover} alt="" loading="lazy" />
                <span className="card-body" style={{ display: "block" }}>
                  <strong>{item.title}</strong>
                  <span className="muted clamp" style={{ marginTop: "0.3rem", fontSize: "0.84rem" }}>
                    {item.description}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
