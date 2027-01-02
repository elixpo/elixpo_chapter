import Link from "next/link";
import { ArtifactFrame } from "@/components/chat/artifact-frame";
import { CopyButton, Markdown } from "@/components/chat/markdown";
import { Brand } from "@/components/site/chrome";
import { Lumi, Scene } from "@/components/ui/scene";
import { isRunning } from "@/lib/publish/frame";
import type { PublishedPage } from "@/lib/publish/read";
import { CopyPage } from "./actions";

/** Text pages are laid out here. Anything that runs is shown inside the sandboxed frame. */
export function PublishedView({ page }: { page: PublishedPage }) {
  const running = isRunning(page.kind);
  const headed = page.kind === "markdown" && /^\s*#\s/.test(page.content);
  return (
    <div className="published has-scene" data-running={running}>
      {!running && <Scene />}
      <header>
        <Brand />
        {running ? <h1>{page.title}</h1> : <span />}
        <CopyPage slug={page.slug} className="btn btn-small" />
        <Link className="published-report" href={`/p/${page.slug}/report`} rel="nofollow">
          Report
        </Link>
      </header>
      {running ? (
        <ArtifactFrame title={page.title} kind={page.kind} content={page.content} />
      ) : (
        <main>
          {!headed && <h1>{page.title}</h1>}
          {page.kind === "markdown" ? (
            <Markdown text={page.content} />
          ) : page.kind === "svg" ? (
            // As a picture, a drawing cannot run scripts or load anything.
            <img
              className="published-drawing"
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(page.content)}`}
              alt={page.title}
            />
          ) : (
            <div className="code-block">
              <div>
                <span className="meta">{page.language || "text"}</span>
                <CopyButton text={page.content} label="Copy code" />
              </div>
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard must reach it */}
              <pre tabIndex={0}>{page.content}</pre>
            </div>
          )}
          <footer>
            <Lumi pose="plane" />
            <span>
              Published by someone using <Link href="/">Elixpo Chat</Link>. Elixpo has not checked it.
            </span>
          </footer>
        </main>
      )}
    </div>
  );
}
