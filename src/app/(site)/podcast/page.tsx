import type { Metadata } from "next";
import { PodcastPlayer } from "@/components/site/podcast-player";

export const metadata: Metadata = { title: "Podcast", description: "The latest Elixpo podcast episode." };

export default function Page() {
  return (
    <>
      <header className="page-head">
        <h1>One topic, properly explained.</h1>
        <p>The latest episode, with its transcript as it plays.</p>
      </header>
      <div className="page-body">
        <PodcastPlayer />
      </div>
    </>
  );
}
