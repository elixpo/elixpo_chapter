"use client";

import { AppWindow, FileSearch, ImagePlus, Link2, Mic, Share2, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAccount } from "@/components/app/app-shell";
import { type ArtifactRef, partsToText } from "@/lib/agent/events";
import { useAgent } from "@/lib/chat/use-agent";
import { api, message } from "@/lib/client";
import { isPackId, type PackId } from "@/lib/models/packs";
import { ArtifactPanel } from "./artifact-panel";
import { Composer } from "./composer";
import { Message } from "./message";

const STARTERS = [
  { icon: FileSearch, text: "Compare three topics from this week's science news, with sources" },
  { icon: ImagePlus, text: "Draw a poster for a small jazz night in a bookshop" },
  { icon: AppWindow, text: "Build a tip calculator I can use right here" },
  { icon: Mic, text: "Write a 30 second bedtime story and read it aloud" },
];

export function ChatView({
  id,
  initialText = "",
  projectId,
}: {
  id?: string;
  initialText?: string;
  projectId?: string;
}) {
  const account = useAccount();
  const agent = useAgent(id);
  const { messages, status, chat } = agent;
  const [pack, setPack] = useState<PackId>("balanced");
  const [panel, setPanel] = useState<ArtifactRef | null>(null);
  const [starter, setStarter] = useState({ text: initialText, key: 0 });
  const share = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const scrollTop = useRef(0);
  const running = status === "running";

  useEffect(() => {
    const saved = localStorage.getItem("pack");
    if (isPackId(saved)) setPack(saved);
  }, []);
  // A saved pack can outlive the plan that unlocked it.
  useEffect(() => {
    if (account && !account.packs.includes(pack)) setPack("balanced");
  }, [account, pack]);

  const choosePack = (next: PackId) => {
    setPack(next);
    localStorage.setItem("pack", next);
  };

  // Follows new text, loading pictures and the panel opening, unless the reader has scrolled up.
  const showThread = messages.length > 0;
  useEffect(() => {
    const element = scroller.current;
    if (!showThread || !element?.firstElementChild) return;
    const observer = new ResizeObserver(() => {
      if (follow.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element.firstElementChild);
    observer.observe(element);
    return () => observer.disconnect();
  }, [showThread]);

  // Opens an artifact when the running turn makes or changes one.
  const lastParts = messages[messages.length - 1]?.parts;
  useEffect(() => {
    if (!running) return;
    const made = lastParts?.findLast((part) => part.type === "artifact");
    if (made?.type === "artifact") setPanel(made.artifact);
  }, [running, lastParts]);

  const send = agent.send;
  const edit = useCallback(
    (messageId: string, text: string) => {
      const original = messages.find((m) => m.id === messageId);
      const attachments = original?.parts.flatMap((part) => (part.type === "asset" ? [part.asset] : []));
      follow.current = true;
      send({ text, attachments, pack, editMessageId: messageId });
    },
    [messages, pack, send],
  );

  // Sends what was typed on the home page. The mark lives in this tab's own storage, so a
  // link from another site can fill the box but never send.
  useEffect(() => {
    if (!account || !initialText || sessionStorage.getItem("send-now") !== initialText) return;
    sessionStorage.removeItem("send-now");
    setStarter((s) => ({ text: "", key: s.key + 1 }));
    send({ text: initialText, pack: account.packs.includes(pack) ? pack : "balanced" });
  }, [account, initialText, pack, send]);

  const composer = (
    <Composer
      key={starter.key}
      running={running}
      initialText={starter.text}
      pack={pack}
      onPack={choosePack}
      onStop={agent.stop}
      onSend={(text, attachments) => {
        follow.current = true;
        // The composer moves to the bottom of the page and must start empty there.
        if (starter.text) setStarter((s) => ({ text: "", key: s.key + 1 }));
        send({ text, attachments, pack, projectId });
      }}
    />
  );

  if (!messages.length && status !== "loading" && !agent.error) {
    return (
      <div className="chat">
        <div className="chat-col" style={{ overflowY: "auto" }}>
          <div className="welcome">
            <h1>
              What are we <em>making today?</em>
            </h1>
            {composer}
            {!projectId && (
              <div className="starters">
                {STARTERS.map(({ icon: Icon, text }) => (
                  <button type="button" key={text} onClick={() => setStarter((s) => ({ text, key: s.key + 1 }))}>
                    <Icon size={18} /> {text}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  const title = chat?.title ?? (messages[0] ? partsToText(messages[0].parts).slice(0, 60) : "");
  return (
    <div className="chat" data-panel={Boolean(panel)}>
      <div className="chat-col">
        <header className="chat-head">
          <h1>{title || "Chat"}</h1>
          {chat && (
            <button type="button" className="btn btn-small" onClick={() => share.current?.showModal()}>
              <Share2 size={14} /> Share
            </button>
          )}
        </header>
        <div
          className="chat-scroll"
          ref={scroller}
          onScroll={(event) => {
            const el = event.currentTarget;
            // Growing content also fires scroll events; only moving up means the reader left the end.
            if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) follow.current = true;
            else if (el.scrollTop < scrollTop.current) follow.current = false;
            scrollTop.current = el.scrollTop;
          }}
        >
          <div className="thread">
            {messages.map((item, index) => {
              const isLast = index === messages.length - 1;
              return (
                <Message
                  key={item.id}
                  message={item}
                  live={running && isLast}
                  progress={isLast ? agent.progress : ""}
                  onOpenArtifact={setPanel}
                  onEdit={running ? undefined : (text) => edit(item.id, text)}
                  onRegenerate={!running && isLast ? () => send({ text: "", pack, regenerate: true }) : undefined}
                />
              );
            })}
            {agent.error && (
              <div className="notice" role="alert">
                <span>{agent.error.message}</span>
                {agent.error.code === "out_of_credits" || agent.error.code === "upgrade_required" ? (
                  <Link className="btn btn-small" href="/pricing">
                    See plans
                  </Link>
                ) : agent.error.code !== "load" && !running && messages.length > 0 && chat ? (
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={() => send({ text: "", pack, regenerate: true })}
                  >
                    Try again
                  </button>
                ) : null}
              </div>
            )}
          </div>
        </div>
        {agent.error?.code !== "load" && composer}
      </div>
      {panel && <ArtifactPanel key={panel.id} artifact={panel} onClose={() => setPanel(null)} />}
      {chat && (
        <dialog ref={share} aria-label="Share chat">
          <div className="dialog-body">
            <div className="toolbar" style={{ margin: 0 }}>
              <h2>Share this chat</h2>
              <button type="button" className="icon-btn" aria-label="Close" onClick={() => share.current?.close()}>
                <X size={18} />
              </button>
            </div>
            <p className="muted">
              Anyone with the link can read the messages, including ones added later, plus generated media and
              artifacts. Files you attached stay private.
            </p>
            {chat.is_shared && chat.share_slug ? (
              <input
                className="input"
                readOnly
                aria-label="Share link"
                value={`${window.location.origin}/share/${chat.share_slug}`}
                onFocus={(e) => e.target.select()}
              />
            ) : null}
            <div className="dialog-actions">
              {chat.is_shared ? (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={async () => {
                    try {
                      await api(`/api/chats/${chat.id}/share`, { method: "DELETE" });
                      agent.setChat({ ...chat, is_shared: 0, share_slug: null });
                    } catch (error) {
                      toast.error(message(error));
                    }
                  }}
                >
                  Stop sharing
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-dark"
                onClick={async () => {
                  try {
                    const slug =
                      chat.is_shared && chat.share_slug
                        ? chat.share_slug
                        : (await api<{ slug: string }>(`/api/chats/${chat.id}/share`, { method: "POST" })).slug;
                    agent.setChat({ ...chat, is_shared: 1, share_slug: slug });
                    await navigator.clipboard.writeText(`${window.location.origin}/share/${slug}`);
                    toast.success("Link copied");
                  } catch (error) {
                    toast.error(message(error));
                  }
                }}
              >
                <Link2 size={15} /> {chat.is_shared ? "Copy link" : "Create link"}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </div>
  );
}
