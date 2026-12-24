import { ShowPage, showMetadata } from "@/components/site/show-page";

export const dynamic = "force-dynamic";
export const generateMetadata = () => showMetadata("news");

export default function Page() {
  return <ShowPage kind="news" />;
}
