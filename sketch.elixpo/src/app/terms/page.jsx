'use client'

import CanvasPageLayout from '@/components/landing/CanvasPageLayout'
import content from '../../../content/terms-of-service.md'

export default function TermsPage() {
  return (
    <CanvasPageLayout
      title="Terms of Service"
      description="The rules for using LixSketch, ownership of your work, acceptable use, and the open-source license."
      icon="bx bx-file"
      tags={['terms', 'license', 'acceptable use']}
      breadcrumbs={[
        { label: 'Terms' },
      ]}
      backHref="/"
      backLabel="Back to Home"
      tone="yellow"
      content={content}
    />
  )
}
