"use client";

import { FolderClosed, Images, Menu, MoreHorizontal, Pin, Plus, Search, Settings, WandSparkles } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Brand } from "@/components/site/chrome";
import type { PlanId } from "@/lib/billing/plans";
import type { Conversation, SearchHit } from "@/lib/chat/db";
import { api, message } from "@/lib/client";
import type { PackId } from "@/lib/models/packs";

export interface Account {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  plan: PlanId;
  packs: PackId[];
  video: boolean;
}

const AccountContext = createContext<Account | null>(null);
export const useAccount = () => useContext(AccountContext);

const NAV = [
  { href: "/studio", label: "Studio", icon: WandSparkles },
  { href: "/library", label: "Library", icon: Images },
  { href: "/projects", label: "Projects", icon: FolderClosed },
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

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [account, setAccount] = useState<Account | null>(null);
  const [chats, setChats] = useState<Conversation[] | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const search = useRef<HTMLDialogElement>(null);

  const refresh = useCallback(() => {
    api<{ chats: Conversation[] }>("/api/chats")
      .then((data) => setChats(data.chats))
      .catch(() => setChats((current) => current ?? []));
  }, []);

  useEffect(() => {
    api<{ user: Account | null }>("/api/auth/me")
      .then(({ user }) => {
        if (user) setAccount(user);
        // The cookie was there but the session has ended.
        else window.location.href = `/api/auth/login?next=${encodeURIComponent(window.location.pathname)}`;
      })
      .catch((error) => toast.error(message(error)));
    refresh();
    window.addEventListener("chats-changed", refresh);
    const keys = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        search.current?.showModal();
      }
      if (event.key === "Escape") setMenu(null);
    };
    window.addEventListener("keydown", keys);
    return () => {
      window.removeEventListener("chats-changed", refresh);
      window.removeEventListener("keydown", keys);
    };
  }, [refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: moving to a page closes the menus
  useEffect(() => {
    setOpen(false);
    setMenu(null);
  }, [pathname]);

  useEffect(() => {
    if (!menu) return;
    const close = (event: MouseEvent) => {
      if (!(event.target as Element).closest(".side-chat")) setMenu(null);
    };
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [menu]);

  const change = async (chat: Conversation, body: Record<string, unknown> | null) => {
    setMenu(null);
    try {
      await api(`/api/chats/${chat.id}`, body ? { method: "PATCH", body } : { method: "DELETE" });
      if (pathname === `/chat/${chat.id}` && (!body || body.archived)) router.push("/chat/new");
      window.dispatchEvent(new CustomEvent("chats-changed"));
    } catch (error) {
      toast.error(message(error));
    }
  };

  return (
    <AccountContext.Provider value={account}>
      <div className="app" data-open={open}>
        <aside className="sidebar" aria-label="Workspace">
          <Brand />
          <nav className="side-nav">
            <Link
              className="side-link side-new"
              href="/chat/new"
              onClick={() => window.dispatchEvent(new Event("new-chat"))}
            >
              <Plus size={18} /> New chat
            </Link>
            <button type="button" className="side-link" onClick={() => search.current?.showModal()}>
              <Search size={18} /> Search
            </button>
            {NAV.map(({ href, label, icon: Icon }) => (
              <Link
                key={href}
                className="side-link"
                href={href}
                aria-current={pathname.startsWith(href) ? "page" : undefined}
              >
                <Icon size={18} /> {label}
              </Link>
            ))}
          </nav>
          <div className="side-chats">
            {groupByAge(chats ?? []).map(([label, items]) => (
              <section key={label}>
                <h2>{label}</h2>
                {items.map((chat) => (
                  <div className="side-chat" key={chat.id} data-active={pathname === `/chat/${chat.id}`}>
                    <Link href={`/chat/${chat.id}`}>{chat.title}</Link>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Options for ${chat.title}`}
                      aria-expanded={menu === chat.id}
                      onClick={() => setMenu(menu === chat.id ? null : chat.id)}
                    >
                      {chat.is_pinned ? <Pin size={15} /> : <MoreHorizontal size={16} />}
                    </button>
                    {menu === chat.id && (
                      <div className="menu">
                        <button type="button" onClick={() => change(chat, { pinned: !chat.is_pinned })}>
                          {chat.is_pinned ? "Unpin" : "Pin"}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const title = window.prompt("Rename chat", chat.title)?.trim();
                            if (title) change(chat, { title });
                          }}
                        >
                          Rename
                        </button>
                        <button type="button" onClick={() => change(chat, { archived: true })}>
                          Archive
                        </button>
                        <button
                          type="button"
                          className="error"
                          onClick={() =>
                            window.confirm(`Delete "${chat.title}"? This cannot be undone.`) && change(chat, null)
                          }
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </section>
            ))}
            {chats?.length === 0 && (
              <p className="meta" style={{ padding: "0 0.7rem" }}>
                Your chats will appear here.
              </p>
            )}
          </div>
          <div className="side-foot">
            <Link className="side-link" href="/settings" aria-current={pathname === "/settings" ? "page" : undefined}>
              <Settings size={18} />
              <span className="clamp">{account?.displayName || "Settings"}</span>
            </Link>
            {account?.plan === "free" && (
              <Link className="btn btn-small" href="/pricing" style={{ flex: "none" }}>
                Upgrade
              </Link>
            )}
          </div>
        </aside>
        <button type="button" className="scrim" aria-label="Close menu" onClick={() => setOpen(false)} />
        <main className="main">
          <button type="button" className="icon-btn menu-toggle" aria-label="Open menu" onClick={() => setOpen(true)}>
            <Menu size={18} />
          </button>
          {children}
        </main>
        <SearchDialog ref={search} />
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
