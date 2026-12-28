import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { PublishedView } from "@/components/published/published-page";
import { addresses } from "@/lib/publish/address";
import { isRunning } from "@/lib/publish/frame";
import { countView, describePage, pagesOrigin, publicUrl, readPublished } from "@/lib/publish/read";
import { getDb } from "@/lib/server/env";

type Props = { params: Promise<{ slug: string }> };
export const dynamic = "force-dynamic";
const read = cache(async (slug: string) => readPublished(await getDb(), slug));

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = await read((await params).slug);
  if (!page) return { title: "Nothing is published here", robots: { index: false } };
  const url = publicUrl(await addresses(), page.kind, page.slug);
  const description = describePage(page);
  return {
    title: page.title,
    description,
    alternates: { canonical: url },
    robots: page.indexed ? { index: true, follow: false } : { index: false, follow: false },
    openGraph: {
      type: page.kind === "markdown" ? "article" : "website",
      siteName: "Elixpo Chat",
      title: page.title,
      description,
      url,
      images: [{ url: "/og-image.png", width: 1200, height: 630 }],
    },
    twitter: { card: "summary_large_image", title: page.title, description },
  };
}

export default async function Page({ params }: Props) {
  const page = await read((await params).slug);
  if (!page) notFound();
  const where = await addresses();
  // With a separate host set, code runs there and never on a page of this one.
  if (isRunning(page.kind) && pagesOrigin(where)) redirect(publicUrl(where, page.kind, page.slug));
  await countView(await getDb(), page.slug, (await headers()).get("user-agent"));
  return <PublishedView page={page} />;
}
