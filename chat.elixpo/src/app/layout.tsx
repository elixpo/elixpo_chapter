import type { Metadata, Viewport } from "next";
import { Toaster } from "sonner";
import { SITE_URL } from "@/lib/site";
import "./global.css";

const description =
  "Elixpo Chat is one place to ask, search the web, make images, video and audio, and build documents and small apps.";

export const viewport: Viewport = { themeColor: "#fbfbf8" };
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: "Elixpo Chat", template: "%s | Elixpo Chat" },
  description,
  applicationName: "Elixpo Chat",
  icons: { icon: "/favicon.ico" },
  openGraph: {
    type: "website",
    siteName: "Elixpo Chat",
    title: "Elixpo Chat",
    description,
    images: [{ url: "/og-image.png", width: 1200, height: 630 }],
  },
  twitter: { card: "summary_large_image" },
};

// Runs before paint, so a dark theme never flashes light.
const themeScript = `try{var t=localStorage.getItem("theme")||"light";if(t==="dark"||(t==="system"&&matchMedia("(prefers-color-scheme: dark)").matches))document.documentElement.dataset.theme="dark"}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        {children}
        <Toaster position="top-center" />
      </body>
    </html>
  );
}
