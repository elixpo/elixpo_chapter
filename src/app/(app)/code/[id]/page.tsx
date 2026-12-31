import { CodeSession } from "@/components/code/code-session";

export const metadata = { title: "Code session" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <CodeSession key={id} id={id} />;
}
