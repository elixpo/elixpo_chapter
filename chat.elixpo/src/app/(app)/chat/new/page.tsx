"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { ChatView } from "@/components/chat/chat-view";

function NewChat() {
  const params = useSearchParams();
  const [key, setKey] = useState(0);
  const [temporary, setTemporary] = useState(false);
  const [start] = useState(() => ({ text: params.get("q") ?? "", project: params.get("project") ?? undefined }));
  // The address becomes /chat/<id> while this page stays mounted, so a second
  // "New chat" needs a reset, not a navigation.
  useEffect(() => {
    const reset = () => {
      setKey((n) => n + 1);
      setTemporary(false);
    };
    window.addEventListener("new-chat", reset);
    return () => window.removeEventListener("new-chat", reset);
  }, []);
  return (
    <ChatView
      key={key}
      initialText={key ? "" : start.text}
      projectId={key ? undefined : start.project}
      temporary={temporary}
      onTemporary={setTemporary}
    />
  );
}

export default function Page() {
  return (
    <Suspense>
      <NewChat />
    </Suspense>
  );
}
