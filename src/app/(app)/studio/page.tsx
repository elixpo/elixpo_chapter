import { Studio } from "@/components/app/studio";

export const metadata = { title: "Studio" };

type Props = { searchParams: Promise<{ mode?: string }> };

export default async function Page({ searchParams }: Props) {
  const { mode } = await searchParams;
  return <Studio key={mode} start={mode} />;
}
