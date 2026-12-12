export const metadata = {
  title: 'Terms of Service',
  description:
    'Terms for using LixSketch: account responsibility, ownership of your work, acceptable use, share links, trademarks, and the MIT license.',
  keywords: ['LixSketch terms', 'terms of service', 'acceptable use', 'MIT license'],
  openGraph: {
    title: 'LixSketch Terms of Service',
    description:
      'The rules for using LixSketch, ownership of your work, acceptable use, and the open-source license.',
    images: [{ url: '/og-image.png', width: 1280, height: 720, alt: 'LixSketch Terms of Service' }],
  },
  twitter: {
    title: 'LixSketch Terms of Service',
    description: 'Account responsibility, ownership of your work, acceptable use, and licensing.',
    images: ['/og-image.png'],
  },
  alternates: { canonical: '/terms' },
}

export default function TermsLayout({ children }) {
  return children
}
