'use client'

import { PageSection } from '@patternfly/react-core'
import Recipes from '@/components/recipes/Recipes'

export default function Page() {
  return (
    <PageSection padding={{ default: 'noPadding' }} style={{ padding: 0 }}>
      <Recipes />
    </PageSection>
  )
}
