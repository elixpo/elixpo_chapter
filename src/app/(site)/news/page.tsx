import type { Metadata } from "next";
import { NewsPlayer } from "@/components/site/news-player";

export const metadata: Metadata = { title: "News", description: "A short spoken summary of today's stories." };

export default function Page() {
  return (
    <>
      <header className="page-head">
        <h1>Today, in a few minutes.</h1>
        <p>Short spoken stories, each with a link to where it came from.</p>
      </header>
      <div className="page-body">
        <NewsPlayer />
      </div>
    </>
  );
}
