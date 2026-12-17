"use client";
import { Suspense } from "react";
import { PageSection } from "@patternfly/react-core";
import Sizing from "./Sizing";

export default function CalculatorPage() {
  return (
    <PageSection
      padding={{ default: 'noPadding' }}
      style={{ padding: 0 }}
    >
      {/* This page reads its shared-view link with `useSearchParams`. */}
      <Suspense fallback={null}>
        <Sizing />
      </Suspense>
    </PageSection>
  );
}
