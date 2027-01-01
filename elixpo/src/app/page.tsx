import { StoryHome } from "@/components/StoryHome";
import { createPageMetadata, serializeJsonLd } from "@/lib/seo";
import organization from "../../content/organization.json";

export const metadata = createPageMetadata({
  title: "Open-source projects, mentoring, and research",
  description: "Elixpo is an open-source project foundry. Maintainers mentor contributors through real projects and Hacktoberfest, and are applying for GSoC 2027.",
  path: "/",
});

const jsonLd = { "@context": "https://schema.org", "@graph": [
  { "@type": "Organization", "@id": "https://elixpo.com/#organization", name: "Elixpo", url: "https://elixpo.com", logo: "https://elixpo.com/logos/logo.webp", description: organization.fullDescription, knowsAbout: ["Open-source software", "Open-source mentoring", "Open research"], identifier: { "@type": "PropertyValue", propertyID: "Udyam Registration Number", value: organization.registration.number, url: organization.registration.verifyUrl }, sameAs: ["https://github.com/elixpo", "https://github.com/elixpo/elixpo_chapter", "https://huggingface.co/Elixpo", organization.urls.discord.url], subjectOf: { "@type": "WebSite", name: "Elixpo · Google Summer of Code 2027", url: organization.urls.gsoc.url } },
  { "@type": "WebSite", "@id": "https://elixpo.com/#website", name: "Elixpo", url: "https://elixpo.com", description: organization.oneLineDescription, publisher: { "@id": "https://elixpo.com/#organization" }, inLanguage: "en" },
] };

export default function Home() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
      />
      <StoryHome />
    </>
  );
}
