import type { Metadata } from "next";
import { SettingsView } from "@/components/app/settings";

export const metadata: Metadata = { title: "Settings" };

export default async function Page({ searchParams }: { searchParams: Promise<{ section?: string }> }) {
  return <SettingsView section={(await searchParams).section} />;
}
