import { ArrowUpRight } from "lucide-react";
import { Lumi } from "@/components/ui/scene";
import { ELIXPO_APPS, pageMetadata } from "@/lib/site";

export const metadata = pageMetadata(
  "/apps",
  "Elixpo apps",
  "LixBlogs, LixSketch, LixSearch, Crumb and the other Elixpo apps, and how each one works with Elixpo Chat.",
);

export default function Page() {
  return (
    <>
      <header className="page-head">
        <Lumi pose="puzzle" />
        <h1>The rest of Elixpo.</h1>
        <p>The other apps from the same team, and how each one goes with Chat.</p>
      </header>
      <div className="page-body">
        <div className="feature-list">
          {ELIXPO_APPS.map((app) => (
            <article className="info-card" key={app.label}>
              <h2>{app.label}</h2>
              <p>{app.text}</p>
              <p className="info-with">{app.with}</p>
              <a className="btn btn-small" href={app.href}>
                {new URL(app.href).hostname} <ArrowUpRight size={14} />
              </a>
            </article>
          ))}
        </div>
      </div>
    </>
  );
}
