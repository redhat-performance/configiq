'use client'

import { PageSection } from '@patternfly/react-core'
import RoutingEconomics from './RoutingEconomics'

export default function Page() {
  return (
    <PageSection
      padding={{ default: 'noPadding' }}
      style={{
        padding: 0,
      }}
    >
      <RoutingEconomics />
    </PageSection>
  )
}
