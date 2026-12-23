"use client";

import { AppWindow, ArrowRight, FileText, Globe, ImageIcon } from "lucide-react";
import { useRef, useState } from "react";

const STARTERS = [
  { icon: Globe, label: "Search the web", text: "Find this week's biggest space news and list your sources" },
  { icon: ImageIcon, label: "Draw something", text: "Draw a lighthouse at dusk in the style of a woodcut print" },
  { icon: AppWindow, label: "Build an app", text: "Build a small app that splits a bill between friends" },
  { icon: FileText, label: "Write a document", text: "Write a one-page plan for learning Spanish in three months" },
];

/** The prompt box. A starter fills it, so it can be changed before sending. */
export function HeroPrompt() {
  const [text, setText] = useState("");
  const input = useRef<HTMLInputElement>(null);

  return (
    <>
      <form className="hero-prompt" action="/chat/new" onSubmit={() => sessionStorage.setItem("send-now", text)}>
        <input
          ref={input}
          name="q"
          required
          autoComplete="off"
          placeholder="Ask or describe something to make"
          aria-label="Your message"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button className="btn btn-dark" type="submit" aria-label="Start chat">
          <span>Start chat</span>
          <ArrowRight size={18} />
        </button>
      </form>
      <div className="hero-starters" role="group" aria-label="Example messages">
        {STARTERS.map(({ icon: Icon, label, text: example }) => (
          <button
            type="button"
            className="btn"
            key={label}
            onClick={() => {
              setText(example);
              input.current?.focus();
            }}
          >
            <Icon size={16} />
            {label}
          </button>
        ))}
      </div>
    </>
  );
}
