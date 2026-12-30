import { NextResponse } from 'next/server'
import { loadPublishedTemplate } from '@/lib/templateMetadata'

export const runtime = 'edge'

export async function GET(request, context) {
  const { slug } = await context.params
  const template = await loadPublishedTemplate(slug)
  if (!template?.cover) return NextResponse.json({ error: 'Template not found' }, { status: 404 })

  let bytes
  try {
    bytes = Uint8Array.from(atob(template.cover.base64), (char) => char.charCodeAt(0))
  } catch {
    return NextResponse.json({ error: 'Template not found' }, { status: 404 })
  }

  return new NextResponse(bytes, {
    headers: {
      'Content-Type': template.cover.contentType,
      'Cache-Control': 'public, max-age=300, s-maxage=300',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
