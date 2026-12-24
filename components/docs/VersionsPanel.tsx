'use client';

import {
  Card,
  CardBody,
  CardTitle,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
} from '@patternfly/react-core';
import { useEmbed } from '@/contexts/EmbedContext';
import { useCatalog } from '@/lib/hooks/useCatalog';
import { getShortCommit, getVersionString } from '@/lib/version';
import styles from './VersionsPanel.module.css';

/**
 * The versions a page is running, collected where a reader can look them up
 * instead of pinning a strip across every framed tool page.
 */
export function VersionsPanel() {
  const { pluginVersion } = useEmbed();
  const { simulators, isLoading, error } = useCatalog();
  const site = `${getVersionString()} · ${getShortCommit()}`;

  return (
    <section className={styles.panel} aria-labelledby="versions-title" data-testid="versions-panel">
      <Card>
        <CardTitle component="h2" id="versions-title">Versions</CardTitle>
        <CardBody>
          <DescriptionList isCompact className={styles.list} aria-label="Running versions">
            <DescriptionListGroup>
              <DescriptionListTerm>ConfigIQ</DescriptionListTerm>
              <DescriptionListDescription>
                <span className={styles.value}>{site}</span>
              </DescriptionListDescription>
            </DescriptionListGroup>
            {pluginVersion ? (
              <DescriptionListGroup>
                <DescriptionListTerm>Plugin</DescriptionListTerm>
                <DescriptionListDescription>
                  <span className={styles.value}>{pluginVersion}</span>
                </DescriptionListDescription>
              </DescriptionListGroup>
            ) : null}
            {simulators.map(simulator => (
              <DescriptionListGroup key={simulator.id}>
                <DescriptionListTerm>{simulator.label}</DescriptionListTerm>
                <DescriptionListDescription>
                  <span className={styles.value}>
                    {simulator.version ?? 'version unavailable'}
                    {simulator.revision ? ` · ${simulator.revision.slice(0, 7)}` : ''}
                  </span>
                </DescriptionListDescription>
              </DescriptionListGroup>
            ))}
          </DescriptionList>
          {simulators.length === 0 ? (
            <p className={styles.note}>
              {isLoading
                ? 'Loading simulator versions…'
                : error
                  ? `Could not load simulator versions: ${error}`
                  : 'No simulators reported by the server.'}
            </p>
          ) : null}
        </CardBody>
      </Card>
    </section>
  );
}
