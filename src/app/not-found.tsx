import Link from "next/link";
import { SiteFooter } from "@/components/site/chrome";
import { SiteHeader } from "@/components/site/header";
import { Lumi, Scene } from "@/components/ui/scene";

export default function NotFound() {
  return (
    <>
      <SiteHeader />
      <main className="has-scene">
        <Scene />
        <div className="page-head">
          <Lumi pose="lost" />
          <p className="eyebrow">404</p>
          <h1>This page does not exist.</h1>
          <p>Lumi checked twice, once under the sofa. The link may be old, or the chat may no longer be shared.</p>
          <p>
            <Link className="btn btn-dark" href="/chat/new">
              Start a chat
            </Link>{" "}
            <Link className="btn" href="/help">
              Get help
            </Link>
          </p>
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
