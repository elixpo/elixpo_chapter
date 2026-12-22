"use client";

import { Check, Copy } from "lucide-react";
import { memo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export function CopyButton({ text, label = "Copy" }: { text: string | (() => string); label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="icon-btn"
      aria-label={copied ? "Copied" : label}
      title={label}
      onClick={async () => {
        await navigator.clipboard.writeText(typeof text === "function" ? text() : text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      }}
    >
      {copied ? <Check size={16} /> : <Copy size={16} />}
    </button>
  );
}

function CodeBlock({ children, language }: { children: React.ReactNode; language: string }) {
  const pre = useRef<HTMLPreElement>(null);
  return (
    <div className="code-block">
      <div>
        <span className="meta">{language || "text"}</span>
        <CopyButton text={() => pre.current?.textContent ?? ""} label="Copy code" />
      </div>
      <pre ref={pre}>{children}</pre>
    </div>
  );
}

/** Raw HTML is not rendered, and remote images become links so a reply cannot leak data through a URL. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer noopener nofollow">
              {children}
            </a>
          ),
          img: ({ src, alt }) =>
            typeof src === "string" && src.startsWith("/api/assets/") ? (
              <img src={src} alt={alt ?? ""} />
            ) : (
              <a href={typeof src === "string" ? src : undefined} target="_blank" rel="noreferrer noopener nofollow">
                {alt || "Image link"}
              </a>
            ),
          table: ({ children }) => (
            <div style={{ overflowX: "auto" }}>
              <table>{children}</table>
            </div>
          ),
          pre: ({ children }) => {
            const className = (children as React.ReactElement<{ className?: string }>)?.props?.className ?? "";
            return <CodeBlock language={/language-([\w+#-]+)/.exec(className)?.[1] ?? ""}>{children}</CodeBlock>;
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
