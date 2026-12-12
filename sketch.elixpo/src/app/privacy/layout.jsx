export const metadata = {
  title: 'Privacy Policy',
  description:
    'How LixSketch collects, uses, and stores account details, workspaces, and media — with end-to-end encryption and local-only mode.',
  keywords: ['LixSketch privacy', 'privacy policy', 'end-to-end encryption', 'data storage'],
  openGraph: {
    title: 'LixSketch Privacy Policy',
    description:
      'What LixSketch collects, how it is used, and how end-to-end encryption keeps your canvas private.',
    images: [{ url: '/og-image.png', width: 1280, height: 720, alt: 'LixSketch Privacy Policy' }],
  },
  twitter: {
    title: 'LixSketch Privacy Policy',
    description: 'What we collect, how we use it, and how your canvas stays encrypted.',
    images: ['/og-image.png'],
  },
  alternates: { canonical: '/privacy' },
}

export default function PrivacyLayout({ children }) {
  return children
}
