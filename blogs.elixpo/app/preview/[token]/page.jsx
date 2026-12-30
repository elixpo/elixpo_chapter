export const runtime = 'edge';
export const dynamic = 'force-dynamic';

import { getSession } from "../../../lib/auth";
import { getDB } from "../../../lib/cloudflare";
import { resolvePreviewToken } from "../../../lib/draftPreview";
import { canEditBlog } from "../../../lib/permissions";
import Client from "./client";

export async function generateMetadata() {
    return {
        title: { absolute: "Draft preview" },
        description: "Private story preview on LixBlogs.",
        referrer: "no-referrer",
        robots: {
            index: false,
            follow: false,
            nocache: true,
            googleBot: { index: false, follow: false },
        },
        openGraph: {
            title: "Draft preview · LixBlogs",
            description: "Private story preview on LixBlogs.",
            siteName: "LixBlogs",
        },
        twitter: {
            card: "summary",
            title: "Draft preview · LixBlogs",
            description: "Private story preview on LixBlogs.",
        },
    };
}

export default async function PreviewPage({ params }) {
    const { token } = await params;
    const db = getDB();
    const result = await resolvePreviewToken(db, token);

    if (!result.ok) {
        return <Client state="unavailable" />;
    }

    const session = await getSession();
    let canEdit = false;
    if (session?.userId) {
        const perm = await canEditBlog(db, result.blog.id, session.userId);
        canEdit = !!perm.ok;
    }

    return (
        <Client
            state="ready"
            blog={result.blog}
            preview={result.preview}
            canEdit={canEdit}
        />
    );
}
