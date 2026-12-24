'use client';

import * as React from 'react';
import {
  Alert,
  AlertActionLink,
  Button,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Radio,
  Spinner,
  Toolbar,
  ToolbarContent,
  ToolbarItem,
  Tooltip,
} from '@patternfly/react-core';
import DownloadIcon from '@patternfly/react-icons/dist/esm/icons/download-icon';
import FileExportIcon from '@patternfly/react-icons/dist/esm/icons/file-export-icon';
import FileImportIcon from '@patternfly/react-icons/dist/esm/icons/file-import-icon';
import InfoCircleIcon from '@patternfly/react-icons/dist/esm/icons/info-circle-icon';
import TimesIcon from '@patternfly/react-icons/dist/esm/icons/times-icon';
import TrashIcon from '@patternfly/react-icons/dist/esm/icons/trash-icon';
import Link from 'next/link';

import { DownloadManifestButton } from '@/components/deploy/DownloadManifestButton';
import { ClusterDeployButton } from '@/components/deploy/ClusterDeployButton';
import { useEmbed } from '@/contexts/EmbedContext';
import { useCapabilities } from '@/lib/hooks/useCapabilities';
import { comparisonCsv } from '@/lib/comparison/csv';
import { comparisonDeployDisabledReason } from '@/lib/comparison/deployment';
import {
  backfillComparisonCosts,
  isLegacyCost,
  mergeCostFigures,
  mergeRecomputedCosts,
  recomputeLegacyCosts,
  type ComparisonCostSources,
} from '@/lib/comparison/backfill';
import {
  mergeMemoryFigures,
  missingMemory,
  resolveCandidateMemory,
  memoryInputsKey,
  type MemoryFigures,
  type MemoryOutcome,
} from '@/lib/comparison/memory-backfill';
import {
  COMPARISON_SECTIONS,
  formatMetric,
  formatNumber,
  metricsFor,
  simulatorLabel,
  type ComparisonMetric,
} from '@/lib/comparison/metrics';
import {
  clearComparison,
  exportComparisonJson,
  importComparison,
  loadComparison,
  removeComparisonEntry,
  writeComparison,
} from '@/lib/comparison/storage';
import {
  emptyComparisonDocument,
  type ComparisonCandidateEntry,
  type ComparisonDocument,
  type ComparisonEntry,
} from '@/lib/comparison/types';

import styles from './CompareResults.module.css';

type Notice =
  | { kind: 'success' | 'danger' | 'info'; message: string }
  | null;

interface CompareResultsProps {
  /** Overrides for tests; the page reads the browser's own set. */
  load?: () => ReturnType<typeof loadComparison>;
  /**
   * Prices that can complete a saved result whose cost figures were missing,
   * or null when no catalogue has loaded yet.
   */
  costSources?: ComparisonCostSources | null;
  /** Overrides for tests; the page asks the memory endpoint. */
  resolveMemory?: (entry: ComparisonCandidateEntry) => Promise<MemoryOutcome>;
}

type MemoryStatus = { kind: 'pending' } | { kind: 'unavailable'; reason: string };

/**
 * One attempt per saved id and the inputs it was sized from, so an import that
 * reuses an id for a different configuration is asked about afresh.
 */
function memoryAttemptKey(entry: ComparisonCandidateEntry): string {
  return `${entry.id}\u0000${memoryInputsKey(entry)}`;
}

function timestamp(date: string): string {
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function fileName(extension: 'csv' | 'json'): string {
  const day = new Date().toISOString().slice(0, 10);
  return `configiq-comparison-${day}.${extension}`;
}

function download(contents: string, name: string, type: string): void {
  const blob = new Blob([contents], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function formatDelta(metric: ComparisonMetric, difference: number): string {
  const magnitude = Math.abs(difference);
  const formatted = metric.formatter ? metric.formatter(magnitude) : formatNumber(magnitude, metric.digits ?? 1);
  return difference > 0 ? `▲ ${formatted}` : `▼ ${formatted}`;
}

/**
 * The direction of a difference, not a judgement.
 *
 * Higher is better for throughput and lower is better for latency, so the
 * comparison reports which way a value moved and leaves the reading to the
 * user.
 */
function deltaFor(
  metric: ComparisonMetric,
  value: number | string | null,
  baseline: ComparisonEntry | null,
): string | null {
  if (metric.kind !== 'number' || baseline == null) return null;
  if (typeof value !== 'number') return null;
  const base = metric.value(baseline);
  if (typeof base !== 'number' || !Number.isFinite(base)) return null;
  const difference = value - base;
  return difference === 0 ? 'no change' : formatDelta(metric, difference);
}

interface EntryColumnProps {
  entry: ComparisonEntry;
  isBaseline: boolean;
  onBaseline: (id: string) => void;
  onDetails: (entry: ComparisonEntry) => void;
  onRemove: (entry: ComparisonEntry) => void;
  /** Whether this deployment can render an artifact to download. */
  downloadAvailable: boolean;
  /** Why the deploy action is unavailable for this entry, or null. */
  deployDisabledReason: string | null;
}

function EntryColumn({
  entry,
  isBaseline,
  onBaseline,
  onDetails,
  onRemove,
  downloadAvailable,
  deployDisabledReason,
}: EntryColumnProps) {
  const { canDeploy } = useEmbed();
  return (
    <th scope="col" className={styles.entryCell}>
      <div className={styles.entryHead}>
        <span className={styles.entryName}>{entry.name}</span>
        <span className={styles.entryMeta}>{entry.model}</span>
        <span className={styles.entryMeta}>
          {entry.systemLabel} · {simulatorLabel(entry)}
        </span>
        <span className={styles.entryMeta}>
          {entry.engineVersion == null ? 'Engine not reported' : `Engine ${entry.engineVersion}`}
        </span>
        <span className={styles.entrySaved}>Saved {timestamp(entry.savedAt)}</span>
        <div className={styles.entryActions}>
          <Radio
            id={`baseline-${entry.id}`}
            name="comparison-baseline"
            label="Baseline"
            isChecked={isBaseline}
            onChange={() => onBaseline(entry.id)}
          />
          {/* Icon-only actions: every control names its column in its
              accessible name, because the column heading is a sibling of the
              button rather than its label. */}
          <div className={styles.entryIcons} role="group" aria-label={`Actions for ${entry.name}`}>
            <Tooltip content="Details">
              <Button
                variant="control"
                size="sm"
                className={styles.iconButton}
                icon={<InfoCircleIcon />}
                aria-label={`Details for ${entry.name}`}
                onClick={() => onDetails(entry)}
              />
            </Tooltip>
            {canDeploy
              ? <ClusterDeployButton
                iconOnly
                accessibleName={entry.name}
                engine={entry.deployment?.engine ?? null}
                system={entry.system}
                isl={entry.workload.isl ?? 0}
                osl={entry.workload.osl ?? 0}
                concurrency={entry.workload.concurrency ?? null}
                modelConfigData={entry.deployment?.modelConfigData ?? null}
                disabledReason={deployDisabledReason}
              />
              : downloadAvailable && <DownloadManifestButton
                iconOnly
                accessibleName={entry.name}
                engine={entry.deployment?.engine ?? null}
                system={entry.system}
                isl={entry.workload.isl ?? 0}
                osl={entry.workload.osl ?? 0}
                concurrency={entry.workload.concurrency ?? null}
                modelConfigData={entry.deployment?.modelConfigData ?? null}
                disabledReason={deployDisabledReason}
              />
            }
            <Tooltip content="Remove from comparison">
              <Button
                variant="danger"
                size="sm"
                className={`${styles.iconButton} ${styles.dangerAction}`}
                icon={<TrashIcon />}
                aria-label={`Remove ${entry.name} from the comparison`}
                onClick={() => onRemove(entry)}
              />
            </Tooltip>
          </div>
        </div>
      </div>
    </th>
  );
}

export function CompareResults({
  load = loadComparison,
  costSources = null,
  resolveMemory = resolveCandidateMemory,
}: CompareResultsProps) {
  const capabilities = useCapabilities();
  const [document, setDocument] = React.useState<ComparisonDocument>(emptyComparisonDocument);
  const [loaded, setLoaded] = React.useState(false);
  const [baselineId, setBaselineId] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<Notice>(null);
  const [detailsId, setDetailsId] = React.useState<string | null>(null);
  const [confirmClear, setConfirmClear] = React.useState(false);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const [memoryStatus, setMemoryStatus] = React.useState<Record<string, MemoryStatus>>({});
  const memoryAttempted = React.useRef(new Set<string>());
  // Figures that were estimated but could not be written. They stay on screen
  // for the visit: a later reload of the stored set must not drop them.
  const memoryUnsaved = React.useRef(new Map<string, { entry: ComparisonCandidateEntry; figures: MemoryFigures }>());
  const mounted = React.useRef(true);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  React.useEffect(() => {
    const loadedSet = load();
    setDocument(loadedSet.document);
    setLoaded(true);
    if (loadedSet.problem != null) {
      setNotice({ kind: 'danger', message: loadedSet.problem });
    }
  }, [load]);

  const applyUnsavedMemory = React.useCallback(
    (stored: ComparisonDocument) =>
      Array.from(memoryUnsaved.current.values()).reduce(
        (merged, kept) => mergeMemoryFigures(merged, kept.entry, kept.figures),
        stored,
      ),
    [],
  );

  // A saved result keeps the cost figures its page could see. Completing a
  // missing one here means an old or costings-off snapshot still shows a price,
  // and the table and an export of it agree because both read this document.
  React.useEffect(() => {
    if (!loaded || costSources == null) return;
    const backfilled = backfillComparisonCosts(document, costSources);
    if (backfilled.document === document) return;

    // Another tab may have saved or removed a result since this page loaded.
    // Read the set that is in storage now and copy only the completed figures
    // onto it, so this write neither restores what was removed nor drops what
    // was added.
    const current = load();
    if (current.problem != null) {
      setDocument(backfilled.document);
      setNotice({
        kind: 'danger',
        message: `Cost figures are shown but could not be saved: ${current.problem}`,
      });
      return;
    }

    const merged = mergeCostFigures(current.document, backfilled.document);
    setDocument(applyUnsavedMemory(merged));
    const written = writeComparison(merged);
    if (!written.ok) {
      setNotice({
        kind: 'danger',
        message: `Cost figures are shown but could not be saved: ${written.problem}`,
      });
    }
  }, [loaded, costSources, document, load, applyUnsavedMemory]);

  // A sweep candidate is saved with no memory because the sweep reports none.
  // Each is sized now from the engine limits it kept, once per visit, and the
  // answer is written back to the set the way completed costs are. A refusal
  // leaves the figures unavailable and says why.
  React.useEffect(() => {
    if (!loaded) return;
    const wanted = document.entries.filter(
      (entry): entry is ComparisonCandidateEntry =>
        missingMemory(entry) && !memoryAttempted.current.has(memoryAttemptKey(entry)),
    );
    if (wanted.length === 0) return;
    for (const entry of wanted) memoryAttempted.current.add(memoryAttemptKey(entry));
    setMemoryStatus(previous => ({
      ...previous,
      ...Object.fromEntries(wanted.map(entry => [memoryAttemptKey(entry), { kind: 'pending' } as const])),
    }));

    const finish = (key: string, status: MemoryStatus | null) => {
      setMemoryStatus(previous => {
        const { [key]: _removed, ...rest } = previous;
        return status == null ? rest : { ...rest, [key]: status };
      });
    };

    void (async () => {
      for (const entry of wanted) {
        const outcome = await resolveMemory(entry);
        if (!mounted.current) return;
        if (!outcome.ok) {
          finish(memoryAttemptKey(entry), { kind: 'unavailable', reason: outcome.reason });
          continue;
        }
        const current = load();
        if (current.problem != null) {
          memoryUnsaved.current.set(memoryAttemptKey(entry), { entry, figures: outcome.figures });
          setDocument(previous => applyUnsavedMemory(previous));
          setNotice({
            kind: 'danger',
            message: `Memory figures are shown but could not be saved: ${current.problem}`,
          });
          finish(memoryAttemptKey(entry), null);
          continue;
        }
        const merged = mergeMemoryFigures(current.document, entry, outcome.figures);
        const written = writeComparison(merged);
        if (!written.ok) {
          memoryUnsaved.current.set(memoryAttemptKey(entry), { entry, figures: outcome.figures });
          setNotice({
            kind: 'danger',
            message: `Memory figures are shown but could not be saved: ${written.problem}`,
          });
        }
        setDocument(applyUnsavedMemory(merged));
        finish(memoryAttemptKey(entry), null);
      }
    })();
  }, [loaded, document, load, resolveMemory, applyUnsavedMemory]);

  const entries = document.entries;
  const legacyCount = entries.filter(isLegacyCost).length;
  const baseline = entries.find(entry => entry.id === baselineId) ?? null;
  // The modal reads the same document as the table, so a figure completed
  // while it is open updates there too.
  const details = entries.find(entry => entry.id === detailsId) ?? null;

  const replaceDocument = (next: ComparisonDocument) => {
    setDocument(next);
    if (!next.entries.some(entry => entry.id === baselineId)) setBaselineId(null);
    if (!next.entries.some(entry => entry.id === detailsId)) setDetailsId(null);
  };

  // Legacy figures were priced per GPU. Repricing replaces them, so it happens
  // only when the reader asks, on the set that is in storage now.
  const handleRecomputeLegacy = () => {
    if (costSources == null) return;
    const current = load();
    if (current.problem != null) {
      setNotice({ kind: 'danger', message: `Costs could not be recomputed: ${current.problem}` });
      return;
    }
    const recomputed = recomputeLegacyCosts(current.document, costSources);
    if (recomputed.recomputed === 0) {
      // Another tab may have repriced the saved set meanwhile; show that set
      // while keeping memory estimates displayed but not yet saved.
      setDocument(applyUnsavedMemory(current.document));
      const remaining = current.document.entries.filter(isLegacyCost).length;
      setNotice(remaining === 0
        ? { kind: 'info', message: 'Every saved result already uses current prices.' }
        : {
          kind: 'info',
          message: `${remaining} saved result${remaining === 1 ? '' : 's'} ${remaining === 1 ? 'lacks' : 'lack'} deployment information and cannot be repriced.`,
        });
      return;
    }
    const merged = mergeRecomputedCosts(current.document, recomputed.document);
    const written = writeComparison(merged);
    if (!written.ok) {
      setNotice({ kind: 'danger', message: `Costs were recomputed but could not be saved: ${written.problem}` });
      return;
    }
    setDocument(applyUnsavedMemory(merged));
    setNotice({
      kind: 'success',
      message: `Repriced ${recomputed.recomputed} saved result${recomputed.recomputed === 1 ? '' : 's'} with whole-instance and whole-server prices.`,
    });
  };

  const handleExportCsv = () => {
    download(comparisonCsv(document), fileName('csv'), 'text/csv;charset=utf-8');
  };

  const handleExportJson = () => {
    download(exportComparisonJson(document), fileName('json'), 'application/json');
  };

  const handleImport = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    let raw: string;
    try {
      raw = await file.text();
    } catch {
      setNotice({ kind: 'danger', message: 'The selected file could not be read.' });
      return;
    }
    const result = importComparison(raw);
    if (!result.ok) {
      setNotice({ kind: 'danger', message: result.problem });
      return;
    }
    replaceDocument(result.document);
    setNotice({
      kind: 'success',
      message: `Imported ${result.document.entries.length} result${result.document.entries.length === 1 ? '' : 's'} from ${file.name}.`,
    });
  };

  const handleRemove = (entry: ComparisonEntry) => {
    const result = removeComparisonEntry(entry.id);
    if (!result.ok) {
      setNotice({ kind: 'danger', message: result.problem });
      return;
    }
    replaceDocument(result.document);
    setNotice({ kind: 'info', message: `Removed ${entry.name} from the comparison.` });
  };

  const handleClear = () => {
    const result = clearComparison();
    setConfirmClear(false);
    if (!result.ok) {
      setNotice({ kind: 'danger', message: result.problem });
      return;
    }
    replaceDocument(result.document);
    setNotice({ kind: 'info', message: 'Cleared every saved result.' });
  };

  // The same control serves the toolbar and the empty state: a fresh browser
  // restores an exported set before it has anything saved.
  const importControl = (
    <>
      <Button variant="secondary" icon={<FileImportIcon />} onClick={() => fileInput.current?.click()}>
        Import JSON
      </Button>
      <input
        ref={fileInput}
        type="file"
        accept="application/json,.json"
        className={styles.fileInput}
        aria-label="Import a comparison set"
        onChange={handleImport}
      />
    </>
  );

  const toolbar = (
    <Toolbar id="comparison-toolbar" ouiaId="ComparisonToolbar">
      <ToolbarContent>
        {baseline != null && (
          <ToolbarItem>
            <Button variant="link" onClick={() => setBaselineId(null)}>
              Clear baseline
            </Button>
          </ToolbarItem>
        )}
        <ToolbarItem align={{ default: 'alignEnd' }} variant="separator" />
        <ToolbarItem>
          <Button
            variant="secondary"
            icon={<FileExportIcon />}
            onClick={handleExportCsv}
          >
            Export CSV
          </Button>
        </ToolbarItem>
        <ToolbarItem>
          <Button
            variant="secondary"
            icon={<DownloadIcon />}
            onClick={handleExportJson}
          >
            Export JSON
          </Button>
        </ToolbarItem>
        <ToolbarItem>
          {importControl}
        </ToolbarItem>
        <ToolbarItem>
          <Button
            variant="danger"
            icon={<TrashIcon />}
            onClick={() => setConfirmClear(true)}
          >
            Clear all
          </Button>
        </ToolbarItem>
      </ToolbarContent>
    </Toolbar>
  );

  const detailsModal = details != null && (
    <Modal
      isOpen
      onClose={() => setDetailsId(null)}
      variant="medium"
      aria-labelledby="comparison-details-title"
    >
      <ModalHeader title={details.name} labelId="comparison-details-title" />
      <ModalBody>
        <dl className={styles.details}>
          {COMPARISON_SECTIONS.flatMap(section =>
            metricsFor(section.id).map(metric => (
              <div key={metric.id}>
                <dt>{metric.label}</dt>
                <dd>{formatMetric(metric, metric.value(details))}</dd>
              </div>
            )),
          )}
          <div>
            <dt>Saved</dt>
            <dd>{timestamp(details.savedAt)}</dd>
          </div>
        </dl>
      </ModalBody>
      <ModalFooter>
        <Link href={details.link}>Open the view behind this result</Link>
        <Button variant="link" onClick={() => setDetailsId(null)}>
          Close
        </Button>
      </ModalFooter>
    </Modal>
  );

  const clearModal = (
    <Modal
      isOpen={confirmClear}
      onClose={() => setConfirmClear(false)}
      variant="small"
      aria-labelledby="comparison-clear-title"
    >
      <ModalHeader title="Clear every saved result?" labelId="comparison-clear-title" />
      <ModalBody>
        This removes all {entries.length} saved results from this browser. Exported files
        are not affected.
      </ModalBody>
      <ModalFooter>
        <Button variant="danger" onClick={handleClear}>
          Clear all
        </Button>
        <Button variant="link" onClick={() => setConfirmClear(false)}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );

  if (!loaded) {
    return (
      <div className={styles.page} aria-busy="true">
        <Spinner aria-label="Loading the comparison" />
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div>
          <h1 className="gc-page-title">Saved results</h1>
          <p className={styles.subtitle}>
            Results you saved from a result page, side by side.
            <br />
            The set lives in this browser only and is never stored by a ConfigIQ service.
          </p>
        </div>
      </div>

      {notice != null && (
        <Alert
          className={styles.notice}
          variant={notice.kind}
          title={notice.message}
          isInline
          actionClose={<Button variant="plain" aria-label="Dismiss" onClick={() => setNotice(null)} icon={<TimesIcon />} />}
        />
      )}

      {legacyCount > 0 && costSources != null && (
        <Alert
          className={styles.notice}
          variant="info"
          isInline
          title={`${legacyCount} saved result${legacyCount === 1 ? ' uses' : 's use'} the older per-GPU cost estimate`}
          actionLinks={<AlertActionLink onClick={handleRecomputeLegacy}>Recompute with current prices</AlertActionLink>}
        >
          Those figures multiplied one GPU price by the GPU count. Recomputing prices whole rented instances
          and whole purchased servers, the same way the result pages now do.
        </Alert>
      )}

      {entries.length === 0 ? (
        <EmptyState className={styles.empty} titleText="No results saved yet" headingLevel="h2">
          <EmptyStateBody>
            Open a result page and choose <strong>Save result</strong> to keep its
            figures here. Saved results can be shown side by side, exported, and imported
            again later.
          </EmptyStateBody>
          <EmptyStateFooter>
            <EmptyStateActions>
              <Link href="/predict" className={styles.emptyAction}>
                Predict performance
              </Link>
              <Link href="/recommend" className={styles.emptyActionSecondary}>
                Recommend sizing
              </Link>
              {importControl}
            </EmptyStateActions>
          </EmptyStateFooter>
        </EmptyState>
      ) : (
        <>
          {toolbar}
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <caption className={styles.caption}>
                Saved results, one per column. Choose a baseline to see each value&apos;s
                difference from it.
              </caption>
              <thead>
                <tr>
                  <th scope="col" className={styles.metricHead} />
                  {entries.map(entry => (
                    <EntryColumn
                      key={entry.id}
                      entry={entry}
                      isBaseline={entry.id === baselineId}
                      onBaseline={setBaselineId}
                      onDetails={entry => setDetailsId(entry.id)}
                      onRemove={handleRemove}
                      downloadAvailable={capabilities.deploy.available}
                      deployDisabledReason={comparisonDeployDisabledReason(entry)}
                    />
                  ))}
                </tr>
              </thead>
              {COMPARISON_SECTIONS.map(section => (
                <tbody key={section.id} className={styles.section}>
                  <tr className={styles.sectionRow}>
                    <th scope="rowgroup">
                      {section.label}
                    </th>
                    {/* The baseline sits above the column it belongs to, once
                        per section, so it does not add a line to every metric
                        row. Empty cells keep the section band full width. */}
                    {entries.map(entry => {
                      const status = section.id === 'memory' && entry.kind === 'candidate'
                        ? memoryStatus[memoryAttemptKey(entry)]
                        : undefined;
                      return (
                        <td key={entry.id}>
                          {entry.id === baselineId ? (
                            <span className={styles.baselineTag}>baseline</span>
                          ) : null}
                          {status?.kind === 'pending' && (
                            <span className={styles.memoryStatus} role="status">
                              Estimating…
                            </span>
                          )}
                          {status?.kind === 'unavailable' && (
                            <Tooltip content={status.reason}>
                              <span
                                className={styles.memoryStatus}
                                tabIndex={0}
                                aria-label={`Memory not estimated for ${entry.name}. ${status.reason}`}
                              >
                                Not estimated
                              </span>
                            </Tooltip>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                  {metricsFor(section.id).map(metric => (
                    <tr key={metric.id}>
                      <th scope="row" className={styles.metricLabel}>
                        {metric.label}
                      </th>
                      {entries.map(entry => {
                        const value = metric.value(entry);
                        const isBaseline = entry.id === baselineId;
                        const delta = isBaseline ? null : deltaFor(metric, value, baseline);
                        return (
                          <td
                            key={entry.id}
                            className={metric.kind === 'number' ? styles.numeric : styles.text}
                          >
                            <span className={styles.value}>{formatMetric(metric, value)}</span>
                            {delta != null && <span className={styles.delta}>{delta}</span>}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>
        </>
      )}

      {detailsModal}
      {clearModal}
    </div>
  );
}
