"use client";

import { ChevronDown, ImagePlus, LoaderCircle, Palette, Sparkles, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { assetUrl } from "@/components/chat/asset";
import { uploadFile } from "@/components/chat/composer";
import { Menu, MenuItem, Select } from "@/components/ui/menu";
import type { AssetRef } from "@/lib/agent/events";
import { costInPollen, creditsFor } from "@/lib/billing/plans";
import { api, message } from "@/lib/client";
import { type CatalogModel, findModel } from "@/lib/models/catalog";
import { MEDIA_ROUTES, PAID_MEDIA_ROUTES } from "@/lib/models/packs";
import { BLUEPRINTS, type Blueprint, CATEGORIES, STYLE_PRESETS } from "@/lib/studio/blueprints";
import { useAccount } from "./app-shell";
import { AssetViewer, type LibraryItem, Thumb } from "./asset-viewer";

type Mode = "image" | "video";
const MODES: { id: Mode; label: string; prompt: string }[] = [
  { id: "image", label: "Image", prompt: "A lighthouse at dusk, woodcut print, two colours" },
  { id: "video", label: "Video", prompt: "A paper boat drifts down a rainy street, camera low and slow" },
];
const SHAPES = [
  { value: "square", label: "Square", note: "1:1" },
  { value: "landscape", label: "Landscape", note: "16:9" },
  { value: "portrait", label: "Portrait", note: "9:16" },
];
const SECONDS = [3, 5, 8, 10];

/** `start` comes from the address, for example /studio?mode=video. */
export function Studio({ start }: { start?: string }) {
  const account = useAccount();
  const [mode, setMode] = useState<Mode>(start === "video" ? "video" : "image");
  const [blueprint, setBlueprint] = useState<Blueprint | null>(null);
  const [category, setCategory] = useState("All");
  const [prompt, setPrompt] = useState("");
  const [style, setStyle] = useState("");
  const [shape, setShape] = useState(start === "video" ? "landscape" : "square");
  const [seconds, setSeconds] = useState(5);
  const [model, setModel] = useState("");
  const [references, setReferences] = useState<AssetRef[]>([]);
  const [models, setModels] = useState<CatalogModel[]>([]);
  const [recent, setRecent] = useState<LibraryItem[] | null>(null);
  const [open, setOpen] = useState<LibraryItem | null>(null);
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const top = useRef<HTMLDivElement>(null);

  const loadRecent = useCallback(
    (kind: Mode) =>
      api<{ assets: LibraryItem[] }>(`/api/assets?origin=generated&kind=${kind}`)
        .then(({ assets }) => setRecent(assets.slice(0, 12)))
        .catch(() => setRecent([])),
    [],
  );
  useEffect(() => {
    api<{ models: CatalogModel[] }>("/api/models")
      .then((data) => setModels(data.models))
      .catch(() => {});
    const carried = sessionStorage.getItem("studio-reference");
    if (!carried) return;
    sessionStorage.removeItem("studio-reference");
    setReferences([JSON.parse(carried)]);
  }, []);
  useEffect(() => {
    loadRecent(mode);
  }, [mode, loadRecent]);

  const editing = references.length > 0;
  const usage = mode === "video" ? { seconds } : { images: 1 };
  // A model whose price cannot be worked out is left out, because it could not be charged for.
  const choices = models.filter(
    (m) =>
      m.category === mode &&
      m.health !== "down" &&
      m.input.includes("text") &&
      m.output.includes(mode) &&
      (!editing || m.input.includes("image")) &&
      costInPollen(m, usage) > 0,
  );
  const task = mode === "video" ? "video" : editing ? "edit" : "image";
  const route = [...((account?.video && PAID_MEDIA_ROUTES[task]) || []), ...MEDIA_ROUTES[task]];
  const automatic = route.map((id) => findModel(models, id)).find((m) => m && m.health !== "down");
  const used = choices.find((m) => m.id === model) ?? automatic;
  const cost = used && creditsFor(used, usage);
  const step = (id: string) => blueprint?.steps.find((s) => s.id === id);
  const missing =
    (step("reference")?.required && !editing) ||
    (step("style")?.required && !style) ||
    ((!blueprint || step("prompt")?.required) && !prompt.trim());
  const locked = mode === "video" && account && !account.video;
  const styleName = STYLE_PRESETS.find((s) => s.id === style)?.label;

  const switchMode = (next: Mode) => {
    setMode(next);
    setBlueprint(null);
    setModel("");
    setShape(next === "video" ? "landscape" : "square");
    if (next === "video") setReferences((all) => all.slice(0, 1));
  };
  const pick = (next: Blueprint) => {
    if (next.type !== mode) switchMode(next.type);
    setBlueprint(next);
    setPrompt("");
    top.current?.scrollIntoView({ block: "start" });
    area.current?.focus({ preventScroll: true });
  };
  const make = async (event: React.FormEvent) => {
    event.preventDefault();
    if (missing || busy || locked) return;
    setBusy(true);
    try {
      await api("/api/studio", {
        body: {
          mode,
          prompt: [blueprint?.instruction, prompt.trim(), styleName && `Art style: ${styleName}.`]
            .filter(Boolean)
            .join("\n"),
          model: model || undefined,
          aspect: shape,
          seconds,
          references: references.map((r) => r.id),
        },
      });
      window.dispatchEvent(new Event("chats-changed"));
      await loadRecent(mode);
    } catch (error) {
      toast.error(message(error));
    } finally {
      setBusy(false);
    }
  };

  const current = MODES.find((m) => m.id === mode) ?? MODES[0];
  return (
    <div className="app-page" ref={top}>
      <header className="toolbar">
        <h1>Studio</h1>
        <div className="segmented" role="group" aria-label="What to make">
          {MODES.map((m) => (
            <button type="button" key={m.id} aria-pressed={mode === m.id} onClick={() => switchMode(m.id)}>
              {m.label}
            </button>
          ))}
        </div>
      </header>

      <form className="studio-bar" onSubmit={make}>
        {blueprint && (
          <div className="studio-recipe">
            <img src={blueprint.cover} alt="" />
            <span>
              <strong>{blueprint.title}</strong>
              <small>{blueprint.description}</small>
            </span>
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
        <div className="studio-prompt">
          {references.map((ref) => (
            <span className="studio-reference" key={ref.id}>
              <img src={assetUrl(ref.id)} alt={ref.name} />
              <button
                type="button"
                aria-label={`Remove ${ref.name}`}
                onClick={() => setReferences((all) => all.filter((r) => r.id !== ref.id))}
              >
                <X size={13} />
              </button>
            </span>
          ))}
          {references.length < (mode === "video" ? 1 : 4) && (
            <button type="button" className="studio-add" onClick={() => picker.current?.click()}>
              <ImagePlus size={20} />
              {step("reference")?.required ? "Add photo" : mode === "video" ? "First frame" : "Reference"}
            </button>
          )}
          <textarea
            ref={area}
            rows={3}
            maxLength={4000}
            aria-label={step("prompt")?.label ?? "Description"}
            placeholder={step("prompt")?.hint ?? (editing ? "Say what to change and what to keep" : current.prompt)}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
          />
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
        <div className="studio-options">
          <Menu
            className="select"
            wide
            label={`Style: ${styleName ?? "none"}`}
            trigger={
              <>
                <Palette size={15} /> <span className="select-value">{styleName ?? "Style"}</span>
                <ChevronDown size={15} />
              </>
            }
          >
            <MenuItem checked={!style} onSelect={() => setStyle("")}>
              No style
            </MenuItem>
            {STYLE_PRESETS.map((preset) => (
              <MenuItem
                key={preset.id}
                icon={<img src={preset.image} alt="" loading="lazy" />}
                checked={style === preset.id}
                onSelect={() => setStyle(preset.id)}
              >
                {preset.label}
              </MenuItem>
            ))}
          </Menu>
          {!(mode === "image" && editing) && (
            <Select label="Shape" value={shape} options={SHAPES} onChange={setShape} />
          )}
          {mode === "video" && (
            <Select
              label="Length"
              value={String(seconds)}
              onChange={(next) => setSeconds(Number(next))}
              options={SECONDS.map((n) => ({ value: String(n), label: `${n} seconds` }))}
            />
          )}
          <Select
            label="Model"
            value={model}
            onChange={setModel}
            options={[
              { value: "", label: "Best for my plan", note: automatic?.title },
              ...choices
                .map((m) => ({ m, credits: creditsFor(m, usage) }))
                .sort((a, b) => a.credits - b.credits)
                .map(({ m, credits }) => ({
                  value: m.id,
                  label: m.title,
                  note: `${credits} ${credits === 1 ? "credit" : "credits"}`,
                })),
            ]}
          />
          {locked ? (
            <Link className="btn btn-dark" href="/pricing">
              Video needs Pro
            </Link>
          ) : (
            <button type="submit" className="btn btn-dark" disabled={Boolean(missing) || busy}>
              {busy ? <LoaderCircle className="spin" size={16} /> : <Sparkles size={16} />}
              {busy ? "Making it" : `Make ${mode}`}
              {cost && !busy ? (
                <small>
                  {cost} {cost === 1 ? "credit" : "credits"}
                </small>
              ) : null}
            </button>
          )}
        </div>
      </form>

      {(busy || Boolean(recent?.length)) && (
        <section aria-live="polite" aria-busy={busy}>
          <div className="toolbar section-title">
            <h2>Recent</h2>
            <Link className="btn btn-small" href="/library">
              Open library
            </Link>
          </div>
          <div className="gallery">
            {busy && (
              <article>
                <div className="gallery-busy">
                  <LoaderCircle className="spin" size={22} />
                  {mode === "video" ? "This can take a few minutes" : "Making it"}
                </div>
              </article>
            )}
            {recent?.slice(0, 5).map((item) => (
              <article key={item.id}>
                <button
                  type="button"
                  className="gallery-open"
                  aria-label={`Open ${item.prompt || item.name}`}
                  onClick={() => setOpen(item)}
                >
                  <Thumb item={item} />
                </button>
              </article>
            ))}
          </div>
        </section>
      )}

      <section>
        <div className="toolbar section-title">
          <h2>Recipes</h2>
          <div className="chips" role="group" aria-label="Recipe category">
            {CATEGORIES.map((name) => (
              <button type="button" key={name} aria-pressed={category === name} onClick={() => setCategory(name)}>
                {name}
              </button>
            ))}
          </div>
        </div>
        <div className="recipes">
          {BLUEPRINTS.filter((b) => category === "All" || b.category === category).map((item) => (
            <button type="button" key={item.id} aria-pressed={blueprint?.id === item.id} onClick={() => pick(item)}>
              <img src={item.cover} alt="" loading="lazy" />
              <span>
                <strong>{item.title}</strong>
                <small>{item.description}</small>
              </span>
            </button>
          ))}
        </div>
      </section>
      {open && (
        <AssetViewer
          key={open.id}
          item={open}
          onClose={() => {
            setOpen(null);
            // "Edit in Studio" from here stays on this page, so take the picture now.
            const carried = sessionStorage.getItem("studio-reference");
            if (!carried) return;
            sessionStorage.removeItem("studio-reference");
            if (mode !== "image") switchMode("image");
            setReferences([JSON.parse(carried)]);
          }}
          onDeleted={(id) => setRecent((all) => all?.filter((a) => a.id !== id) ?? null)}
        />
      )}
    </div>
  );
}
