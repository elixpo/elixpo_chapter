import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ReportForm } from "@/components/published/actions";
import { SiteHeader } from "@/components/site/header";
import { readPublished } from "@/lib/publish/read";
import { getDb } from "@/lib/server/env";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Report a page", robots: { index: false } };

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const page = await readPublished(await getDb(), (await params).slug);
  if (!page) notFound();
  return (
    <>
      <SiteHeader />
      <main className="published-card">
        <ReportForm slug={page.slug} title={page.title} />
      </main>
    </>
  );
}
