import { Alert } from '@patternfly/react-core';

export function TestedGpuEmptyState({ registryAvailable }: { registryAvailable: boolean }) {
  return (
    <Alert
      className="pf-v6-u-mt-md"
      title={registryAvailable ? 'No tested GPU systems are available' : 'Tested GPU data is unavailable'}
      variant="warning"
      isInline
    >
      {registryAvailable
        ? 'This model has no validated GPU systems in the active catalog. Change the model, choose another simulator in Settings, or turn off Tested only.'
        : 'The tested model and GPU registry could not be loaded. Turn off Tested only to use the active catalog.'}
    </Alert>
  );
}
