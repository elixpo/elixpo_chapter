import { ShowPage, showMetadata } from "@/components/site/show-page";

type Props = { params: Promise<{ day: string }> };

export const generateMetadata = async ({ params }: Props) => showMetadata("podcast", (await params).day);

export default async function Page({ params }: Props) {
  return <ShowPage kind="podcast" day={(await params).day} />;
}
