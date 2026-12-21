import type { RegistryPair, RegistryPairStatus } from '../registry-types';

export function registryPair(
  modelId: string,
  systemId: string,
  status: RegistryPairStatus = 'validated',
): RegistryPair {
  return {
    id: `${modelId}__${systemId}`,
    modelId,
    systemId,
    status,
    coverage: null,
    dashboardPath: null,
    gate: { passed: status === 'validated', reasons: [], thresholds: null },
    legacy: true,
  };
}
