import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SharedChat } from "@/components/chat/shared-chat";
import { SiteHeader } from "@/components/site/header";
import { getArtifactsForShare } from "@/lib/agent/artifacts";
import { getMessages, getShared, messageView, parseParts } from "@/lib/chat/db";

type Props = { params: Promise<{ slug: string }> };
export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const chat = await getShared((await params).slug);
  // A share link is for the people it was sent to, not for search engines.
  return { title: chat?.title ?? "Shared chat", robots: { index: false } };
}

export default async function Page({ params }: Props) {
  const chat = await getShared((await params).slug);
  if (!chat) notFound();
  const [rows, artifacts] = await Promise.all([getMessages(chat.id), getArtifactsForShare(chat.id)]);
  const mentioned = new Set(
    rows.flatMap((row) => parseParts(row).flatMap((part) => (part.type === "artifact" ? [part.artifact.id] : []))),
  );
  // Reasoning and attached files are the owner's; only what the page shows is sent.
  const messages = rows.map(messageView).map((message) => ({
    ...message,
    rating: null,
    parts: message.parts.filter(
      (part) => part.type !== "reasoning" && !(message.role === "user" && part.type === "asset"),
    ),
  }));
  return (
    <>
      <SiteHeader />
      <SharedChat title={chat.title} messages={messages} artifacts={artifacts.filter((a) => mentioned.has(a.id))} />
    </>
  );
}
