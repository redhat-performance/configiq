'use client'

import { Suspense } from 'react'
import { PageSection } from '@patternfly/react-core'
import KvCacheCalc from './KvCacheCalc'

export default function Page() {
  return (
    <PageSection
      padding={{ default: 'noPadding' }}
      style={{ padding: 0 }}
    >
      {/* This page reads its shared-view link with `useSearchParams`. */}
      <Suspense fallback={null}>
        <KvCacheCalc />
      </Suspense>
    </PageSection>
  )
}
