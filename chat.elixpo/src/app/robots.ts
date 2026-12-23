import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/api/", "/chat/", "/studio", "/library", "/projects", "/settings", "/skills", "/tasks", "/share/"],
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
