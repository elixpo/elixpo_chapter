/**
 * Tells the other tabs that something happened to a chat. A channel does not
 * hear its own messages, so all of this tab uses one.
 */
export interface ChatNews {
  type: "started" | "ended";
  chat: string;
}

let channel: BroadcastChannel | null = null;
const open = () => {
  if (typeof BroadcastChannel === "undefined") return null;
  channel ??= new BroadcastChannel("chats");
  return channel;
};

export const tellTabs = (news: ChatNews) => open()?.postMessage(news);

export function onNews(handle: (news: ChatNews) => void): () => void {
  const from = open();
  const listen = (event: MessageEvent<ChatNews>) => handle(event.data);
  from?.addEventListener("message", listen);
  return () => from?.removeEventListener("message", listen);
}
