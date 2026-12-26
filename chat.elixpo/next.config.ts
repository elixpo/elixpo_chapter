import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
import type { NextConfig } from "next";

// Browser tests keep their database apart from the one used for development.
const state = process.env.LOCAL_STATE;
initOpenNextCloudflareForDev(state ? { persist: { path: `${state}/v3` } } : undefined);

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async redirects() {
    return [
      { source: "/chat", destination: "/chat/new", permanent: false },
      { source: "/search", destination: "/chat/new", permanent: false },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=(self)" },
        ],
      },
      {
        // A published artifact runs in a frame here. The policy also stops it from moving that frame elsewhere.
        source: "/p/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
