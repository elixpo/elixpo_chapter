import { loadPublishedTemplate } from '@/lib/templateMetadata'

export const runtime = 'edge'

const FALLBACK_IMAGE = {
  url: '/og-image.png',
  width: 1280,
  height: 720,
  alt: 'Elixpo Sketch, hand drawn infinite canvas with real time collaboration',
}

const UNAVAILABLE_TITLE = 'Template not found · LixSketch'
const UNAVAILABLE_DESCRIPTION = 'This template is unavailable or is no longer published.'
const UNAVAILABLE = {
  title: UNAVAILABLE_TITLE,
  description: UNAVAILABLE_DESCRIPTION,
  openGraph: {
    title: UNAVAILABLE_TITLE,
    description: UNAVAILABLE_DESCRIPTION,
    url: '/templates',
    images: [FALLBACK_IMAGE],
  },
  twitter: {
    card: 'summary_large_image',
    title: UNAVAILABLE_TITLE,
    description: UNAVAILABLE_DESCRIPTION,
    images: [FALLBACK_IMAGE.url],
  },
  alternates: { canonical: '/templates' },
  robots: { index: false, follow: false },
}

export async function generateMetadata({ params }) {
  const { slug } = await params
  const template = await loadPublishedTemplate(slug)
  if (!template) return UNAVAILABLE

  const path = `/templates/${template.slug}`
  const description = template.description || 'A public LixSketch workspace template. Fork or clone it into your own encrypted workspace.'
  const image = template.cover
    ? { url: `${path}/cover`, alt: `${template.title} template preview` }
    : FALLBACK_IMAGE

  return {
    title: template.title,
    description,
    keywords: template.tags,
    openGraph: {
      type: 'website',
      title: template.title,
      description,
      url: path,
      images: [image],
    },
    twitter: {
      card: 'summary_large_image',
      title: template.title,
      description,
      images: [image.url],
    },
    alternates: { canonical: path },
  }
}

export default function TemplateLayout({ children }) {
  return children
}
