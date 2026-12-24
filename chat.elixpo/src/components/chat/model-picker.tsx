"use client";

import { ChevronDown, Code2, Gauge, Telescope, Zap } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type Account, useAccount } from "@/components/app/app-shell";
import { Menu, MenuItem, MenuLabel, MenuLine } from "@/components/ui/menu";
import { PLANS } from "@/lib/billing/plans";
import { CHAT_MODELS, EFFORTS, type Effort, isEffort, isPackId, PACKS, type PackId } from "@/lib/models/packs";

export interface ModelChoice {
  pack: PackId;
  /** Empty means the pack decides. */
  model: string;
  effort: Effort;
}

const START: ModelChoice = { pack: "balanced", model: "", effort: "auto" };
const ICONS = { quick: Zap, balanced: Gauge, deep: Telescope, code: Code2 };

/** The cheapest plan that includes a pack. */
const planWith = (pack: PackId) => Object.values(PLANS).find((plan) => plan.packs.includes(pack))?.name ?? "Max";
export const lockFor = (account: Account | null, pack: PackId) =>
  account && !account.packs.includes(pack) ? planWith(pack) : undefined;

/** The saved choice, minus anything the current plan no longer covers. */
export function useModelChoice(): [ModelChoice, (change: Partial<ModelChoice>) => void] {
  const account = useAccount();
  const [choice, setChoice] = useState(START);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("model-choice") ?? "{}");
      setChoice({
        pack: isPackId(saved.pack) ? saved.pack : START.pack,
        model: CHAT_MODELS.some((m) => m.id === saved.model) ? saved.model : "",
        effort: isEffort(saved.effort) ? saved.effort : START.effort,
      });
    } catch {
      // A damaged entry means the defaults.
    }
  }, []);
  const change = useCallback((next: Partial<ModelChoice>) => {
    setChoice((current) => {
      const merged = { ...current, ...next };
      localStorage.setItem("model-choice", JSON.stringify(merged));
      return merged;
    });
  }, []);
  const model = CHAT_MODELS.find((m) => m.id === choice.model);
  const allowed = {
    ...choice,
    pack: lockFor(account, choice.pack) ? START.pack : choice.pack,
    model: model && !lockFor(account, model.pack) ? model.id : "",
  };
  return [allowed, change];
}

export function ModelPicker({
  choice,
  onChange,
}: {
  choice: ModelChoice;
  onChange: (change: Partial<ModelChoice>) => void;
}) {
  const account = useAccount();
  const model = CHAT_MODELS.find((m) => m.id === choice.model);
  const name = model?.name ?? PACKS[choice.pack].name;
  return (
    <Menu
      className="picker"
      label={`Model: ${name}, thinking ${EFFORTS[choice.effort].toLowerCase()}`}
      align="end"
      wide
      trigger={
        <>
          <span>{name}</span>
          {choice.effort !== "auto" && <small>{EFFORTS[choice.effort]}</small>}
          <ChevronDown size={15} />
        </>
      }
    >
      <div className="menu-fixed" role="none">
        <MenuLabel>Thinking</MenuLabel>
        <div className="menu-segments" role="group" aria-label="Thinking">
          {Object.entries(EFFORTS).map(([id, label]) => (
            <button
              type="button"
              key={id}
              role="menuitemradio"
              aria-checked={choice.effort === id}
              tabIndex={-1}
              onClick={() => onChange({ effort: id as Effort })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <MenuLine />
      <MenuLabel>Let Elixpo choose</MenuLabel>
      {Object.values(PACKS).map((pack) => {
        const Icon = ICONS[pack.id];
        return (
          <MenuItem
            key={pack.id}
            icon={<Icon size={17} />}
            note={pack.description}
            checked={!model && choice.pack === pack.id}
            locked={lockFor(account, pack.id)}
            onSelect={() => onChange({ pack: pack.id, model: "" })}
          >
            {pack.name}
          </MenuItem>
        );
      })}
      <MenuLine />
      <MenuLabel>Pick a model</MenuLabel>
      {CHAT_MODELS.map((item) => (
        <MenuItem
          key={item.id}
          note={item.note}
          checked={item.id === choice.model}
          locked={lockFor(account, item.pack)}
          onSelect={() => onChange({ model: item.id, pack: item.pack })}
        >
          {item.name}
        </MenuItem>
      ))}
    </Menu>
  );
}
