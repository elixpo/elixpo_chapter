"use client";

import { Check, ChevronDown, Lock, Search } from "lucide-react";
import Link from "next/link";
import { createContext, useContext, useId, useRef, useState } from "react";

const CloseContext = createContext<() => void>(() => {});
const ITEMS = '[role^="menuitem"]:not([aria-disabled="true"])';

/** Puts an open menu next to its button, above it when there is no room below. */
function place(button: HTMLElement, menu: HTMLElement, align: "start" | "end") {
  const at = button.getBoundingClientRect();
  const gap = 6;
  const edge = 8;
  const below = window.innerHeight - at.bottom - gap - edge;
  const above = at.top - gap - edge;
  const upward = below < Math.min(menu.scrollHeight, 320) && above > below;
  menu.style.setProperty("--menu-height", `${Math.max(140, upward ? above : below)}px`);
  menu.style.setProperty("--menu-min", `${at.width}px`);
  const { offsetWidth: width, offsetHeight: height } = menu;
  const left = align === "end" ? at.right - width : at.left;
  menu.style.setProperty("--menu-x", `${Math.max(edge, Math.min(left, window.innerWidth - width - edge))}px`);
  menu.style.setProperty("--menu-y", `${upward ? at.top - gap - height : at.bottom + gap}px`);
}

/**
 * A button that opens a menu. The browser's popover puts it above everything,
 * closes it on Escape or an outside click and gives focus back to the button.
 */
export function Menu({
  trigger,
  label,
  className = "btn",
  align = "start",
  wide = false,
  disabled,
  children,
}: {
  trigger: React.ReactNode;
  /** Read out for the button when its contents are not a clear name. */
  label?: string;
  className?: string;
  align?: "start" | "end";
  wide?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const typed = useRef({ text: "", at: 0 });

  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>(ITEMS) ?? [])];
  const keys = (event: React.KeyboardEvent) => {
    const all = items();
    const now = all.indexOf(document.activeElement as HTMLElement);
    const typing = event.target instanceof HTMLInputElement;
    const go = (index: number) => {
      event.preventDefault();
      all[(index + all.length) % all.length]?.focus();
    };
    if (event.key === "ArrowDown") go(now + 1);
    else if (event.key === "ArrowUp") go(now < 0 ? all.length - 1 : now - 1);
    else if (typing) return;
    else if (event.key === "Home") go(0);
    else if (event.key === "End") go(all.length - 1);
    else if (event.key === "Tab") menu.current?.hidePopover();
    else if (event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey) {
      const recent = event.timeStamp - typed.current.at < 700;
      typed.current = { text: (recent ? typed.current.text : "") + event.key.toLowerCase(), at: event.timeStamp };
      const found = all.findIndex((item) => item.textContent?.trim().toLowerCase().startsWith(typed.current.text));
      if (found >= 0) go(found);
    }
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        disabled={disabled}
        popoverTarget={id}
      >
        {trigger}
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="menu"
        tabIndex={-1}
        aria-label={label}
        className="menu"
        data-wide={wide}
        onKeyDown={keys}
        onToggle={(event) => {
          // A nested popover's event reaches here too.
          if (event.target !== event.currentTarget) return;
          const opened = event.newState === "open";
          setOpen(opened);
          if (!opened || !button.current || !menu.current) return;
          place(button.current, menu.current, align);
          const first =
            menu.current.querySelector<HTMLElement>("input, [aria-checked='true']") ??
            menu.current.querySelector<HTMLElement>(ITEMS);
          first?.focus({ preventScroll: true });
          first?.scrollIntoView({ block: "nearest" });
        }}
      >
        <CloseContext.Provider value={() => menu.current?.hidePopover()}>{children}</CloseContext.Provider>
      </div>
    </>
  );
}

export function MenuItem({
  icon,
  children,
  note,
  checked,
  locked,
  danger,
  keepOpen,
  href,
  onSelect,
}: {
  icon?: React.ReactNode;
  children: React.ReactNode;
  note?: React.ReactNode;
  /** Set for one of several choices. */
  checked?: boolean;
  /** What unlocks it, such as "Pro". It then leads to the plans. */
  locked?: string;
  danger?: boolean;
  keepOpen?: boolean;
  href?: string;
  onSelect?: () => void;
}) {
  const close = useContext(CloseContext);
  const target = locked ? "/pricing" : href;
  const body = (
    <>
      {icon && <span className="menu-icon">{icon}</span>}
      <span className="menu-text">
        <span>{children}</span>
        {note && <small>{note}</small>}
      </span>
      {locked ? (
        <span className="menu-lock">
          <Lock size={12} /> {locked}
        </span>
      ) : (
        checked && <Check className="menu-check" size={16} />
      )}
    </>
  );
  const shared = {
    className: "menu-item",
    "data-danger": danger,
    "data-locked": Boolean(locked),
    tabIndex: -1,
  };
  if (target) {
    // An API address or another site must not be fetched ahead of the click.
    const Tag = target.startsWith("/") && !target.startsWith("/api/") ? Link : "a";
    return (
      <Tag {...shared} role="menuitem" href={target} onClick={close}>
        {body}
      </Tag>
    );
  }
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-checked is set only for menuitemradio
    <button
      type="button"
      {...shared}
      role={checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={checked}
      onClick={() => {
        if (!keepOpen) close();
        onSelect?.();
      }}
    >
      {body}
    </button>
  );
}

export const MenuLabel = ({ children }: { children: React.ReactNode }) => <p className="menu-label">{children}</p>;
export const MenuLine = () => <hr className="menu-line" />;

export interface Option {
  value: string;
  label: string;
  note?: string;
  group?: string;
  locked?: string;
}

/** One choice from a list. A long list gets a search box. */
export function Select({
  label,
  value,
  options,
  onChange,
  className = "select",
  align,
}: {
  label: string;
  value: string;
  options: Option[];
  onChange: (value: string) => void;
  className?: string;
  align?: "start" | "end";
}) {
  const [query, setQuery] = useState("");
  const long = options.length > 12;
  const needle = query.trim().toLowerCase();
  const shown = needle ? options.filter((o) => `${o.label} ${o.note ?? ""}`.toLowerCase().includes(needle)) : options;
  const current = options.find((o) => o.value === value);
  return (
    <Menu
      label={`${label}: ${current?.label ?? "none"}`}
      className={className}
      align={align}
      trigger={
        <>
          <span className="select-value">{current?.label ?? label}</span>
          <ChevronDown size={15} />
        </>
      }
    >
      {long && (
        <label className="menu-search">
          <Search size={15} />
          <input
            aria-label={`Find in ${label.toLowerCase()}`}
            placeholder="Find"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      )}
      {shown.map((option, index) => (
        <div key={option.value} role="none">
          {option.group && option.group !== shown[index - 1]?.group && <MenuLabel>{option.group}</MenuLabel>}
          <MenuItem
            checked={option.value === value}
            note={option.note}
            locked={option.locked}
            onSelect={() => {
              setQuery("");
              onChange(option.value);
            }}
          >
            {option.label}
          </MenuItem>
        </div>
      ))}
      {!shown.length && <p className="menu-empty">Nothing matches “{query}”.</p>}
    </Menu>
  );
}
