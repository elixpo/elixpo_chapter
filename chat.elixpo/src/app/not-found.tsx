import Link from "next/link";
import { SiteHeader } from "@/components/site/header";

export default function NotFound() {
  return (
    <>
      <SiteHeader />
      <main className="page-head">
        <p className="eyebrow">404</p>
        <h1>This page does not exist.</h1>
        <p>The link may be old, or the chat may no longer be shared.</p>
        <p>
          <Link className="btn btn-dark" href="/chat/new">
            Start a chat
          </Link>
        </p>
      </main>
    </>
  );
}
