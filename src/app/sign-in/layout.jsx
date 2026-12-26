const SIGN_IN_DESCRIPTION = 'Sign in with your Elixpo account to continue on LixSketch.'

export const metadata = {
  title: 'Sign in',
  description: SIGN_IN_DESCRIPTION,
  openGraph: {
    title: 'Sign in | Elixpo Sketch',
    description: SIGN_IN_DESCRIPTION,
    type: 'website',
    url: '/sign-in',
    images: [
      {
        url: '/og-image.png',
        width: 1280,
        height: 720,
        alt: 'Elixpo Sketch sign in',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Sign in | Elixpo Sketch',
    description: SIGN_IN_DESCRIPTION,
    images: ['/og-image.png'],
  },
  robots: { index: false, follow: false },
}

export default function SignInLayout({ children }) {
  return children
}
