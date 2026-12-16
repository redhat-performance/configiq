'use client';

import { PageSection } from '@patternfly/react-core';
import Sources from './Sources';

export default function SourcesPage() {
  return (
    <PageSection
      padding={{ default: 'noPadding' }}
    >
      <Sources />
    </PageSection>
  );
}
