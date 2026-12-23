"use client";

import {
  Archive,
  BookMarked,
  CalendarClock,
  CreditCard,
  FolderClosed,
  Images,
  LoaderCircle,
  LogOut,
  Menu as MenuIcon,
  MoreHorizontal,
  PanelLeft,
  PencilLine,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Smile,
  SquareTerminal,
  Trash2,
  WandSparkles,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Brand } from "@/components/site/chrome";
import { Avatar } from "@/components/ui/avatar";
import { ConfirmHost, confirm } from "@/components/ui/confirm";
import { NameInput } from "@/components/ui/editable-name";
import { Menu, MenuItem, MenuLine } from "@/components/ui/menu";
import { LumiSays, type Pose, Scene } from "@/components/ui/scene";
import { PLANS, type PlanId } from "@/lib/billing/plans";
import type { Conversation, SearchHit } from "@/lib/chat/db";
import { onNews } from "@/lib/chat/news";
import { api, message } from "@/lib/client";
import type { PackId } from "@/lib/models/packs";

export interface Account {
  id: string;
  email: string;
  username: string | null;
  displayName: string;
  avatarUrl: string | null;
  plan: PlanId;
  packs: PackId[];
  video: boolean;
  /** Whether code sessions can be used here. */
  code: boolean;
}

const AccountContext = createContext<Account | null>(null);
export const useAccount = () => useContext(AccountContext);

/** Shown when code sessions are switched on. */
const CODE = { href: "/code", label: "Code", icon: SquareTerminal };
const NAV = [
  { href: "/studio", label: "Studio", icon: WandSparkles },
  { href: "/library", label: "Library", icon: Images },
  { href: "/projects", label: "Projects", icon: FolderClosed },
  { href: "/skills", label: "Skills", icon: BookMarked },
  { href: "/tasks", label: "Tasks", icon: CalendarClock },
];

function groupByAge(chats: Conversation[]) {
  const midnight = new Date().setHours(0, 0, 0, 0);
  const day = 86_400_000;
  const groups: [string, Conversation[]][] = [
    ["Pinned", chats.filter((c) => c.is_pinned)],
    ["Today", chats.filter((c) => !c.is_pinned && c.updated_at >= midnight)],
    ["Last 7 days", chats.filter((c) => !c.is_pinned && c.updated_at < midnight && c.updated_at >= midnight - 6 * day)],
    ["Older", chats.filter((c) => !c.is_pinned && c.updated_at < midnight - 6 * day)],
  ];
  return groups.filter(([, items]) => items.length);
}

export const signOut = () =>
  api("/api/auth/logout", { method: "POST" })
    .then(() => {
      window.location.href = "/";
    })
    .catch((error) => toast.error(message(error)));

/** Credits left today. Quiet until most of them are gone, then it offers more. */
function Credits({ plan }: { plan: PlanId }) {
  const [usage, setUsage] = useState<{ used: number; limit: number; extra: number } | null>(null);
  useEffect(() => {
    const load = () =>
      api<{ used: number; limit: number; extra: number }>("/api/usage")
        .then(setUsage)
        .catch(() => {});
    load();
    window.addEventListener("chats-changed", load);
    return () => window.removeEventListener("chats-changed", load);
  }, []);
  if (!usage) return null;
  const left = Math.max(0, usage.limit - usage.used);
  return (
    <Link className="side-credits" href="/settings?section=plan" data-low={left + usage.extra <= usage.limit * 0.2}>
      <span>
        <strong>{left.toLocaleString()}</strong> of {usage.limit.toLocaleString()} credits left today
      </span>
      <span className="meter" aria-hidden="true">
        <i style={{ width: `${(left / usage.limit) * 100}%` }} />
      </span>
      {usage.extra > 0 && <span>{usage.extra.toLocaleString()} extra credits</span>}
      {plan === "free" && !usage.extra && <span className="side-upgrade">Get more with Plus</span>}
    </Link>
  );
}

function ChatRow({
  chat,
  active,
  change,
}: {
  chat: Conversation;
  active: boolean;
  change: (chat: Conversation, body: Record<string, unknown> | null) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  if (renaming) {
    return (
      <div className="side-chat" data-active="true">
        <NameInput
          value={chat.title}
          label="Chat name"
          onSave={(title) => change(chat, { title })}
          onDone={() => setRenaming(false)}
        />
      </div>
    );
  }
  return (
    <div className="side-chat" data-active={active}>
      <Link href={`/chat/${chat.id}`} title={chat.title} onDoubleClick={() => setRenaming(true)}>
        {chat.title}
        {!chat.running && chat.unread && !active ? <span className="sr-only">, new answer</span> : null}
      </Link>
      {chat.running ? (
        <span className="side-state" role="img" aria-label="Answering" title="Answering">
          <LoaderCircle className="spin" size={14} />
        </span>
      ) : chat.unread && !active ? (
        <span className="side-state" title="New answer">
          <i className="side-new-answer" />
        </span>
      ) : null}
      <Menu className="icon-btn" label={`Options for ${chat.title}`} trigger={<MoreHorizontal size={16} />}>
        <MenuItem
          icon={chat.is_pinned ? <PinOff size={16} /> : <Pin size={16} />}
          onSelect={() => change(chat, { pinned: !chat.is_pinned })}
        >
          {chat.is_pinned ? "Unpin" : "Pin"}
        </MenuItem>
        <MenuItem icon={<PencilLine size={16} />} onSelect={() => setRenaming(true)}>
          Rename
        </MenuItem>
        <MenuItem icon={<Archive size={16} />} onSelect={() => change(chat, { archived: true })}>
          Archive
        </MenuItem>
        <MenuLine />
        <MenuItem
          danger
          icon={<Trash2 size={16} />}
          onSelect={async () => {
            const yes = await confirm({
              title: "Delete this chat?",
              text: `“${chat.title}” and its messages will be gone for good.`,
              action: "Delete",
              danger: true,
            });
            if (yes) change(chat, null);
          }}
        >
          Delete
        </MenuItem>
      </Menu>
    </div>
  );
}

/** What Lumi says at the end of each page. The first path that fits is used. */
const NOTES: [path: string, pose: Pose, line: string][] = [
  ["/studio", "easel", "Describe it badly if you have to. I have seen worse briefs, and some of them were mine."],
  ["/library/published", "plane", "These are out in the world. You can call them back whenever you like."],
  ["/library", "camera", "I keep everything you make in here. Yes, even the seventh try at that logo."],
  ["/projects", "map", "Give each big idea its own room. Mine is mostly bamboo."],
  ["/skills", "wizard", "Teach me once and I will do it your way every time. No treats needed. Fine, one treat."],
  ["/code", "terminal", "Crumb writes the code, you press merge. I supervise, mostly by nodding."],
  ["/tasks", "nap", "You sleep, I work. Then I sleep, and we do not talk about it."],
  ["/settings", "gear", "Turn whatever you like. I will put the loose screws back later."],
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const note = NOTES.find(([path]) => pathname === path || (path !== "/code" && pathname.startsWith(`${path}/`)));
  const router = useRouter();
  const [account, setAccount] = useState<Account | null>(null);
  const [chats, setChats] = useState<Conversation[] | null>(null);
  const [open, setOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const search = useRef<HTMLDialogElement>(null);

  const refresh = useCallback(() => {
    api<{ chats: Conversation[] }>("/api/chats")
      .then((data) => setChats(data.chats))
      .catch(() => setChats((current) => current ?? []));
  }, []);

  useEffect(() => {
    setNarrow(localStorage.getItem("sidebar") === "narrow");
    api<{ user: Account | null }>("/api/auth/me")
      .then(({ user }) => {
        if (user) setAccount(user);
        // The cookie was there but the session has ended.
        else {
          const here = window.location.pathname + window.location.search;
          window.location.href = `/api/auth/login?next=${encodeURIComponent(here)}`;
        }
      })
      .catch((error) => toast.error(message(error)));
    refresh();
    window.addEventListener("chats-changed", refresh);
    const keys = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        search.current?.showModal();
      }
    };
    window.addEventListener("keydown", keys);
    return () => {
      window.removeEventListener("chats-changed", refresh);
      window.removeEventListener("keydown", keys);
    };
  }, [refresh]);

  // Turns run without this page, so the list is asked again while one is running and on coming back.
  const busy = chats?.some((chat) => chat.running) ?? false;
  useEffect(() => {
    const look = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const timer = busy ? setInterval(look, 4000) : undefined;
    const off = onNews(look);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(timer);
      off();
      document.removeEventListener("visibilitychange", look);
    };
  }, [busy, refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: moving to a page closes the sidebar
  useEffect(() => setOpen(false), [pathname]);

  const change = async (chat: Conversation, body: Record<string, unknown> | null) => {
    try {
      await api(`/api/chats/${chat.id}`, body ? { method: "PATCH", body } : { method: "DELETE" });
      if (pathname === `/chat/${chat.id}` && (!body || body.archived)) router.push("/chat/new");
      window.dispatchEvent(new CustomEvent("chats-changed", { detail: body ? { id: chat.id, ...body } : undefined }));
    } catch (error) {
      toast.error(message(error));
    }
  };
  const resize = () => {
    localStorage.setItem("sidebar", narrow ? "wide" : "narrow");
    setNarrow(!narrow);
  };

  return (
    <AccountContext.Provider value={account}>
      <div className="app" data-open={open} data-narrow={narrow}>
        <aside className="sidebar" aria-label="Workspace">
          <div className="side-top">
            <Brand />
            <button
              type="button"
              className="icon-btn side-resize"
              aria-label={narrow ? "Widen sidebar" : "Narrow sidebar"}
              title={narrow ? "Widen sidebar" : "Narrow sidebar"}
              aria-pressed={narrow}
              onClick={resize}
            >
              <PanelLeft size={18} />
            </button>
          </div>
          <nav className="side-nav">
            <Link
              className="side-link side-new"
              href="/chat/new"
              title="New chat"
              onClick={() => window.dispatchEvent(new Event("new-chat"))}
            >
              <Plus size={18} /> <span>New chat</span>
            </Link>
            <button type="button" className="side-link" title="Search" onClick={() => search.current?.showModal()}>
              <Search size={18} /> <span>Search</span>
              <kbd>Ctrl K</kbd>
            </button>
            {[...(account?.code ? [CODE] : []), ...NAV].map(({ href, label, icon: Icon }) => (
              <Link
                key={href}
                className="side-link"
                href={href}
                title={label}
                aria-current={pathname.startsWith(href) ? "page" : undefined}
              >
                <Icon size={18} /> <span>{label}</span>
              </Link>
            ))}
          </nav>
          <div className="side-chats">
            {groupByAge(chats ?? []).map(([label, items]) => (
              <section key={label}>
                <h2>
                  {label === "Pinned" && <Pin size={11} />} {label}
                </h2>
                {items.map((chat) => (
                  <ChatRow key={chat.id} chat={chat} active={pathname === `/chat/${chat.id}`} change={change} />
                ))}
              </section>
            ))}
            {chats?.length === 0 && <p className="side-empty">Your chats will appear here.</p>}
          </div>
          <div className="side-foot">
            {account && <Credits plan={account.plan} />}
            {account ? (
              <Menu
                className="side-account"
                label={`${account.displayName} ${account.username ? `@${account.username}` : account.email} ${PLANS[account.plan].name}, account menu`}
                wide
                trigger={
                  <>
                    <Avatar name={account.displayName} src={account.avatarUrl} />
                    <span className="side-who">
                      <strong>{account.displayName}</strong>{" "}
                      <small>{account.username ? `@${account.username}` : account.email}</small>
                    </span>{" "}
                    <span className="plan-tag">{PLANS[account.plan].name}</span>
                  </>
                }
              >
                <div className="menu-profile" role="none">
                  <Avatar name={account.displayName} src={account.avatarUrl} size={44} />
                  <span>
                    <strong>{account.displayName}</strong>
                    {account.username && <small>@{account.username}</small>}
                    <small>{account.email}</small>
                  </span>
                </div>
                <MenuLine />
                <MenuItem icon={<Settings size={16} />} href="/settings">
                  Settings
                </MenuItem>
                <MenuItem icon={<Smile size={16} />} href="/settings?section=personality">
                  Personality
                </MenuItem>
                <MenuItem icon={<CreditCard size={16} />} href="/settings?section=plan">
                  Plan and usage
                </MenuItem>
                <MenuLine />
                <MenuItem icon={<LogOut size={16} />} onSelect={signOut}>
                  Sign out
                </MenuItem>
              </Menu>
            ) : (
              <span className="side-account" aria-hidden="true" />
            )}
          </div>
        </aside>
        <button type="button" className="scrim" aria-label="Close menu" onClick={() => setOpen(false)} />
        <main className="main has-scene">
          <Scene />
          <button type="button" className="icon-btn menu-toggle" aria-label="Open menu" onClick={() => setOpen(true)}>
            <MenuIcon size={18} />
          </button>
          {children}
          {note && <LumiSays pose={note[1]}>{note[2]}</LumiSays>}
        </main>
        <SearchDialog ref={search} />
        <ConfirmHost />
      </div>
    </AccountContext.Provider>
  );
}

function SearchDialog({ ref }: { ref: React.RefObject<HTMLDialogElement | null> }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);

  useEffect(() => {
    if (!query.trim()) {
      setHits(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api<{ results: SearchHit[] }>(`/api/search?q=${encodeURIComponent(query)}`, { signal: controller.signal })
        .then((data) => setHits(data.results))
        .catch((error) => controller.signal.aborted || toast.error(message(error)));
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape already closes a dialog
    <dialog
      ref={ref}
      aria-label="Search chats"
      onClick={(event) => event.target === ref.current && ref.current?.close()}
    >
      <div className="dialog-body">
        <input
          className="input"
          type="search"
          placeholder="Search your chats"
          aria-label="Search your chats"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <ul className="search-results">
          {hits?.map((hit) => (
            <li key={hit.conversation_id}>
              <Link href={`/chat/${hit.conversation_id}`} onClick={() => ref.current?.close()}>
                <strong>{hit.title}</strong>
                <p className="clamp">{hit.snippet}</p>
              </Link>
            </li>
          ))}
        </ul>
        {hits?.length === 0 && <p className="muted">No chat matches “{query}”.</p>}
      </div>
    </dialog>
  );
}
