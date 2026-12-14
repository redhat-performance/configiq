import React, { useEffect, useRef, useState } from 'react';
import { Button, Title } from '@patternfly/react-core';
import { attachConfigiqAdapter } from '../../lib/rhoai/adapter';
import { createDeploymentOperations } from '../../lib/rhoai/operations';

declare const CONFIGIQ_URL: string;

export default function ConfigIQPage() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [frameKey, setFrameKey] = useState(0);
  useEffect(() => {
    if (!frame.current) return;
    const operations = createDeploymentOperations();
    const detach = attachConfigiqAdapter({
      frame: frame.current, configiqOrigin: new URL(CONFIGIQ_URL).origin,
      getCapabilities: operations.capabilities, execute: operations.execute,
    });
    return () => { detach(); operations.dispose(); };
  }, [frameKey]);
  return <section aria-label="ConfigIQ" style={{
    display: 'flex', flexDirection: 'column', height: 'calc(100dvh - 120px)', minHeight: 480, padding: 16, gap: 12,
  }}>
    <header style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
      <Title headingLevel="h1">ConfigIQ</Title>
      <a href={CONFIGIQ_URL} target="_blank" rel="noopener noreferrer">Open in new tab</a>
      <Button variant="secondary" onClick={() => setFrameKey(value => value + 1)}>Reload embedded page</Button>
    </header>
    <p style={{ margin: 0 }}>If prompted, authorize access through OpenShift in the new tab, then reload the embedded page.</p>
    <iframe key={frameKey} ref={frame} title="ConfigIQ inference sizing" src={CONFIGIQ_URL}
      referrerPolicy="no-referrer" allow="clipboard-write"
      style={{ flex: 1, width: '100%', minHeight: 360, border: 0 }} />
  </section>;
}
