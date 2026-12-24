'use client'

import { Suspense } from 'react'
import { PageSection } from '@patternfly/react-core'

import Recipes from '@/components/recipes/Recipes'

export default function Page() {
  return (
    <PageSection padding={{ default: 'noPadding' }} style={{ padding: 0 }}>
      {/* The page reads its shared-view link with `useSearchParams`. */}
      <Suspense fallback={null}>
        <Recipes />
      </Suspense>
    </PageSection>
  )
}
