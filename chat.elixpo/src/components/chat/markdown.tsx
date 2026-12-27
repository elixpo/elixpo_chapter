"use client";

import { Check, Copy } from "lucide-react";
import { memo, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { citedPlace, citeFiles, useCitedFiles } from "./citations";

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
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a long line is scrolled with the keyboard */}
      <pre ref={pre} tabIndex={0}>
        {children}
      </pre>
    </div>
  );
}

/** Raw HTML is not rendered, and remote images become links so a reply cannot leak data through a URL. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const cited = useCitedFiles();
  const files = cited?.files;
  const plugins = useMemo(() => (files?.length ? [remarkGfm, citeFiles(files)] : [remarkGfm]), [files]);
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={plugins}
        components={{
          a: ({ href, children }) => {
            const place = cited && citedPlace(href, cited.files);
            if (place) {
              return (
                <button type="button" className="cite" onClick={() => cited.open(place.asset, place.at)}>
                  {children}
                </button>
              );
            }
            return (
              <a href={href} target="_blank" rel="noreferrer noopener nofollow">
                {children}
              </a>
            );
          },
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
