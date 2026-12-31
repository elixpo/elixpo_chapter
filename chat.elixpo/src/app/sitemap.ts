import type { MetadataRoute } from "next";
import { listShows } from "@/lib/shows";
import { SITE_URL } from "@/lib/site";

export const dynamic = "force-dynamic";

const PAGES: [path: string, changes: "daily" | "weekly" | "monthly", priority: number][] = [
  ["", "weekly", 1],
  ["/features", "monthly", 0.9],
  ["/pricing", "monthly", 0.9],
  ["/models", "daily", 0.8],
  ["/news", "daily", 0.7],
  ["/podcast", "daily", 0.7],
  ["/help", "monthly", 0.6],
  ["/apps", "monthly", 0.5],
  ["/discover", "daily", 0.4],
  ["/privacy", "monthly", 0.2],
];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const pages = PAGES.map(([path, changeFrequency, priority]) => ({ url: SITE_URL + path, changeFrequency, priority }));
  try {
    const shows = await Promise.all([listShows("podcast", 200), listShows("news", 200)]);
    return [
      ...pages,
      ...shows
        .flat()
        .map((show) => ({ url: `${SITE_URL}/${show.kind}/${show.day}`, lastModified: show.day, priority: 0.5 })),
    ];
  } catch (error) {
    console.error("Episodes left out of the sitemap", error);
    return pages;
  }
}
