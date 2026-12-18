'use client';

import type { SimulatorDescriptor } from '@/lib/hooks/useCatalog';
import { getShortCommit, getVersionString } from '@/lib/version';

/**
 * What this page is running, in one place for both chrome shapes.
 *
 * `sidebar` is the footer on the console's dark navigation. A framed page hides
 * that navigation, so `framed` draws the same lines as a compact strip outside
 * it. The plugin line appears only when the bundle announced its version over
 * the embed channel: an older console has nothing to announce, and printing the
 * site's version twice would be worse than printing one.
 */
export function VersionFooter({
  variant,
  simulators,
  pluginVersion,
}: {
  variant: 'sidebar' | 'framed';
  simulators: readonly SimulatorDescriptor[];
  pluginVersion?: string | null;
}) {
  const site = `ConfigIQ ${getVersionString()} · ${getShortCommit()}`;

  if (variant === 'framed') {
    return (
      <div className="gc-version-strip" data-testid="version-strip">
        <span>{site}</span>
        {pluginVersion ? <span>Plugin {pluginVersion}</span> : null}
        {simulators.map(simulator => (
          <span key={simulator.id}>
            {simulator.label} {simulator.version ?? 'version unavailable'}
            {simulator.revision ? ` · ${simulator.revision.slice(0, 7)}` : ''}
          </span>
        ))}
      </div>
    );
  }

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
