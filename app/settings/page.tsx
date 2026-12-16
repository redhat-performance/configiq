'use client';

import { PageSection } from '@patternfly/react-core';
import { Settings } from './Settings';

export default function Page() {
  return (
    <PageSection
      padding={{ default: 'noPadding' }}
    >
      <Settings />
    </PageSection>
  );
}
