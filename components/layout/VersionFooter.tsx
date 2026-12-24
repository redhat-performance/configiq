'use client';

import type { SimulatorDescriptor } from '@/lib/hooks/useCatalog';
import { getShortCommit, getVersionString } from '@/lib/version';

/**
 * What this page is running, in the footer on the console's dark navigation.
 *
 * A framed page hides that navigation, so it no longer carries a second
 * version line; the same details, plus the dashboard plugin, are listed on the
 * Documentation page. The plugin line appears only when the bundle announced
 * its version over the embed channel: an older console has nothing to announce,
 * and printing the site's version twice would be worse than printing one.
 */
export function VersionFooter({
  simulators,
  pluginVersion,
}: {
  simulators: readonly SimulatorDescriptor[];
  pluginVersion?: string | null;
}) {
  const site = `ConfigIQ ${getVersionString()} · ${getShortCommit()}`;

  return (
    // Intentional typography exception: this is chrome, not console content,
    // and stays at 11px/10px rather than the 11.5px floor.
    <div
      data-testid="version-footer"
      style={{
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        padding: '12px 16px',
        borderTop: '1px solid #2d2d2d',
        fontSize: '11px',
        fontFamily: 'var(--font-mono)',
        color: 'rgba(255,255,255,0.4)',
        lineHeight: '1.4'
      }}
    >
      <div>{site}</div>
      {pluginVersion ? <div style={{ marginTop: '2px' }}>Plugin {pluginVersion}</div> : null}
      {simulators.map(simulator => (
        <div key={simulator.id} style={{ fontSize: '10px', marginTop: '2px' }}>
          {simulator.label} {simulator.version ?? 'version unavailable'}
          {simulator.revision ? ` · ${simulator.revision.slice(0, 7)}` : ''}
        </div>
      ))}
    </div>
  );
}
