import { useRef } from 'react';

/** Restore a GPU replaced by the filter unless a manual pick or link supersedes it. */
export function useTestedSystemRestore({
  system,
  catalog,
  setTestedOnly,
  restoreSystem,
}: {
  system: string;
  catalog: readonly { systemId: string }[];
  setTestedOnly: (enabled: boolean) => void;
  restoreSystem: (system: string) => void;
}) {
  const previousSystem = useRef<string | null>(null);

  function forgetPreviousSystem() {
    previousSystem.current = null;
  }

  function onTestedOnlyChange(enabled: boolean) {
    setTestedOnly(enabled);
    if (enabled) {
      previousSystem.current = system;
      return;
    }

    const previous = previousSystem.current;
    forgetPreviousSystem();
    if (previous && previous !== system && catalog.some(option => option.systemId === previous)) {
      restoreSystem(previous);
    }
  }

  return { onTestedOnlyChange, forgetPreviousSystem };
}
