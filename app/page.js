import { getPortfolioPersons, getPersonContent, publicAssetExists } from "@/lib/content";
import { buildLandingJsonLd } from "@/lib/seo";
import LandingClient from "@/components/LandingClient";

export default function LandingPage() {
  const profiles = getPortfolioPersons().map((slug) => {
    const profile = getPersonContent(slug, "profile");
    const about = getPersonContent(slug, "about");
    const catalogImage = `/assets/${slug}/about/landing-card.webp`;

    return {
      slug,
      ...profile,
      catalogImage: publicAssetExists(catalogImage)
        ? catalogImage
        : about.intro?.portraitImage || catalogImage,
    };
  });
  const landingJsonLd = buildLandingJsonLd(profiles);

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(landingJsonLd).replace(/</g, "\\u003c"),
        }}
      />
      <LandingClient profiles={profiles} />
    </>
  );
}
