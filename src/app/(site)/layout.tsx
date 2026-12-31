import { SiteFooter } from "@/components/site/chrome";
import { SiteHeader } from "@/components/site/header";
import { Scene } from "@/components/ui/scene";

export default function SiteLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <SiteHeader />
      <main className="has-scene">
        <Scene />
        {children}
      </main>
      <SiteFooter />
    </>
  );
}
