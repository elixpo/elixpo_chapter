'use client'

import CanvasPageLayout from '@/components/landing/CanvasPageLayout'
import content from '../../../content/privacy.md'

export default function PrivacyPage() {
  return (
    <CanvasPageLayout
      title="Privacy Policy"
      description="What LixSketch collects, how it is used, and how end-to-end encryption keeps your canvas private."
      icon="bx bx-lock-alt"
      tags={['privacy', 'encryption', 'data']}
      breadcrumbs={[
        { label: 'Privacy' },
      ]}
      backHref="/"
      backLabel="Back to Home"
      tone="mint"
      content={content}
    />
  )
}
