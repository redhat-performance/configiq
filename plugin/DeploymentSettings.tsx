import React from 'react';
import {
  Alert, Button, Form, FormGroup, FormSelect, FormSelectOption,
  Modal, ModalBody, ModalFooter, ModalHeader, TextArea, TextInput,
} from '@patternfly/react-core';
import type { DeploymentFields } from './src/recipe-types';

export type Draft = { entryId: string; project: string; edits: DeploymentFields };

export default function DeploymentSettings({ draft, projects, disabled, error, change, review, cancel }: {
  draft: Draft; projects: string[]; disabled: boolean; error: string;
  change: (draft: Draft) => void; review: () => void; cancel: () => void;
}) {
  function edit(fields: Partial<DeploymentFields>) {
    change({ ...draft, edits: { ...draft.edits, ...fields } });
  }
  return (
    <Modal isOpen onClose={cancel} aria-labelledby="deploy-settings-title" variant="medium">
      <ModalHeader title="Quick deploy" labelId="deploy-settings-title" />
      <ModalBody>
        <Form id="deployment-settings" onSubmit={event => { event.preventDefault(); review(); }}>
          {error && <Alert isInline variant="danger" title={error} />}
          <FormGroup label="Deployment name" fieldId="deploy-name" isRequired>
            <TextInput id="deploy-name" isRequired isDisabled={disabled} maxLength={63}
              value={draft.edits.name} onChange={(_, name) => edit({ name })} />
          </FormGroup>
          <FormGroup label="Namespace" fieldId="deploy-project" isRequired>
            <FormSelect id="deploy-project" value={draft.project} isDisabled={disabled}
              onChange={(_, project) => change({ ...draft, project })}>
              {projects.map(p => <FormSelectOption key={p} value={p} label={p} />)}
            </FormSelect>
          </FormGroup>
          <FormGroup label="Model URI" fieldId="deploy-uri" isRequired>
            <TextInput id="deploy-uri" isRequired isDisabled={disabled} maxLength={2048}
              value={draft.edits.uri} onChange={(_, uri) => edit({ uri })} />
            <p>Make sure the model is accessible from this namespace.</p>
          </FormGroup>
          <FormGroup label="Display name" fieldId="deploy-display">
            <TextInput id="deploy-display" isDisabled={disabled} maxLength={128}
              value={draft.edits.displayName} onChange={(_, displayName) => edit({ displayName })} />
          </FormGroup>
          <FormGroup label="Description" fieldId="deploy-description">
            <TextArea id="deploy-description" isDisabled={disabled} maxLength={1024}
              value={draft.edits.description} onChange={(_, description) => edit({ description })} />
          </FormGroup>
        </Form>
      </ModalBody>
      <ModalFooter>
        <Button type="submit" form="deployment-settings" isDisabled={disabled} isLoading={disabled}>Review deployment</Button>
        <Button variant="link" isDisabled={disabled} onClick={cancel}>Cancel</Button>
      </ModalFooter>
    </Modal>
  );
}
