import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CopyPage } from "@/components/published/actions";
import { SiteHeader } from "@/components/site/header";
import { describePage, readPublished } from "@/lib/publish/read";
import { getDb } from "@/lib/server/env";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Make your own copy", robots: { index: false } };

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const page = await readPublished(await getDb(), (await params).slug);
  if (!page) notFound();
  return (
    <>
      <SiteHeader />
      <main className="published-card">
        <h1>{page.title}</h1>
        <p className="muted">{describePage(page)}</p>
        <p>Your copy opens in a new chat, where you can change it. The original stays as it is.</p>
        <div className="dialog-actions">
          <Link className="btn" href={`/p/${page.slug}`} prefetch={false}>
            Back to the page
          </Link>
          <CopyPage slug={page.slug} />
        </div>
      </main>
    </>
  );
}
