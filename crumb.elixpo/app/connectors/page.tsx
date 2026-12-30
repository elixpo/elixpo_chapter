import { redirect } from 'next/navigation'

/** Connectors live on /connect; keep /connectors links and bookmarks working. */
export default async function ConnectorsRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (typeof value === 'string') query.set(key, value)
  redirect(`/connect${query.size ? `?${query}` : ''}`)
}
