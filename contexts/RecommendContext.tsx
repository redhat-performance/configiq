'use client';

import * as React from 'react';
import {
  type RecommendResult,
} from '@/lib/api/recommend';
import { readRecommendStream } from '@/lib/api/recommend-stream';
import {
  buildFrontierRequest,
  fetchFrontier,
  FrontierRequestError,
} from '@/lib/api/pareto';
import { collateRecommendation } from '@/lib/pareto/recommendation';
import type { DebugPayload } from '@/lib/debug/types';
import type { FrontierState } from '@/lib/types/pareto';

export type SizingGoal = 'latency' | 'demand' | 'capacity';

/** Which action produced the currently displayed result. */
export type RunMode = 'sizing' | 'pareto' | null;

/** Objective sent to AISimulators; derived from the sizing goal. */
export type RecommendObjective =
  | 'min_gpus'
  | 'throughput_demand'
  | 'pareto'
  | 'concurrency_capacity';

export interface RecommendParams {
  model_path: string;
  system: string;
  isl: number;
  osl: number;
  max_seq_len?: number;
  prefill_max_seq_len?: number;
  decode_max_seq_len?: number;
  /** `enforce` applies the latency SLA; `none` is a demand or capacity run. */
  sla_mode: 'enforce' | 'none';
  /** Explicit sizing objective. Omitted callers fall back to the sla_mode mapping. */
  objective?: RecommendObjective;
  ttft?: number;
  tpot?: number;
  backend?: string;
  backend_version?: string;
  target_concurrency?: number;
  target_request_rate?: number;
  request_latency?: number;
  prefix?: number;
  model_config?: Record<string, unknown> | null;
  /** Simulator identifier discovered from the catalog; open by design. */
  simulator?: string;
  /**
   * Search shape the selected simulator reports (`windowed` or `single`). This
   * is a proxy hint, not a simulator request field, so it is never forwarded.
   */
  search_strategy?: 'windowed' | 'single';
  fabric?: string | null;
  /**
   * Serving mode the user selected. `agg` asks the service to search aggregated
   * candidates only. A Pareto sweep omits it and keeps both deployment modes.
   */
  mode?: 'agg' | 'disagg';
  /**
   * True when this request was submitted by the Pareto action. The objective
   * stays the visible sizing goal so the dirty check can compare the same form
   * fields; the sweep request itself always uses `objective: 'pareto'`.
   */
  pareto?: boolean;
}

interface RecommendState {
  params: RecommendParams | null;
  runMode: RunMode;
  isLoading: boolean;
  result: RecommendResult | null;
  error: string | null;
  errorCode: string | null;
  elapsed: number;
  debugRequest: DebugPayload;
  debugResponse: DebugPayload;
  debugStatus: number | null;
  debugDuration: number | null;
  /**
   * Pareto run state. A Pareto action runs the sizing recommendation and the
   * sweep together: the recommendation is collated into this list so it can be
   * plotted and listed beside the candidates the sweep evaluated.
   */
  frontier: FrontierState;
  startSizing: (params: RecommendParams) => void;
  startPareto: (params: RecommendParams) => void;
  reset: () => void;
}

const RecommendContext = React.createContext<RecommendState>({
  params: null,
  runMode: null,
  isLoading: false,
  result: null,
  error: null,
  errorCode: null,
  elapsed: 0,
  debugRequest: null,
  debugResponse: null,
  debugStatus: null,
  debugDuration: null,
  frontier: { status: 'idle' },
  startSizing: () => {},
  startPareto: () => {},
  reset: () => {},
});

function requestBodyFor(p: RecommendParams): Record<string, unknown> {
  const objective: RecommendObjective = p.objective
    ?? (p.sla_mode === 'enforce' ? 'min_gpus' : 'throughput_demand');
  const body: Record<string, unknown> = {
    model_path: p.model_path,
    system: p.system,
    isl: p.isl,
    osl: p.osl,
    sla_mode: p.sla_mode,
    objective,
  };

  if (objective === 'concurrency_capacity') {
    // Capacity is a design input: N sequences at the per-sequence context
    // length. It carries no latency bound and no arrival rate.
    body.target_concurrency = p.target_concurrency;
  } else if (objective === 'throughput_demand') {
    // A demand run measures an arrival rate. It carries no latency target and
    // no concurrency target, so the service cannot fabricate an SLA for it.
    body.target_request_rate = p.target_request_rate;
  } else {
    if (p.request_latency != null) body.request_latency = p.request_latency;
    else {
      if (p.ttft != null) body.ttft = p.ttft;
      if (p.tpot != null) body.tpot = p.tpot;
    }
    if (p.target_request_rate != null) body.target_request_rate = p.target_request_rate;
    else body.target_concurrency = p.target_concurrency ?? 32;
  }

  if (p.max_seq_len != null) body.max_seq_len = p.max_seq_len;
  if (p.prefill_max_seq_len != null) body.prefill_max_seq_len = p.prefill_max_seq_len;
  if (p.decode_max_seq_len != null) body.decode_max_seq_len = p.decode_max_seq_len;
  if (p.backend) body.backend = p.backend;
  if (p.backend_version) body.backend_version = p.backend_version;
  if (p.prefix != null && p.prefix > 0) body.prefix = p.prefix;
  if (p.model_config != null) body.model_config = p.model_config;
  if (p.simulator) body.simulator = p.simulator;
  if (p.search_strategy) body.search_strategy = p.search_strategy;
  if (p.fabric !== undefined) body.fabric = p.fabric;
  if (p.mode != null) body.mode = p.mode;
  return body;
}

export function RecommendProvider({ children }: { children: React.ReactNode }) {
  const [params, setParams] = React.useState<RecommendParams | null>(null);
  const [runMode, setRunMode] = React.useState<RunMode>(null);
  const [isLoading, setIsLoading] = React.useState(false);
  const [result, setResult] = React.useState<RecommendResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [errorCode, setErrorCode] = React.useState<string | null>(null);
  const [elapsed, setElapsed] = React.useState(0);
  const [debugRequest, setDebugRequest] = React.useState<DebugPayload>(null);
  const [debugResponse, setDebugResponse] = React.useState<DebugPayload>(null);
  const [debugStatus, setDebugStatus] = React.useState<number | null>(null);
  const [debugDuration, setDebugDuration] = React.useState<number | null>(null);
  const [frontier, setFrontier] = React.useState<FrontierState>({ status: 'idle' });

  const abortRef = React.useRef<AbortController | null>(null);
  const frontierAbortRef = React.useRef<AbortController | null>(null);
  const timerRef = React.useRef<ReturnType<typeof setInterval> | null>(null);

  const clearTimer = React.useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  React.useEffect(() => {
    if (!isLoading) { clearTimer(); return; }
    setElapsed(0);
    timerRef.current = setInterval(() => setElapsed(e => e + 1), 1000);
    return clearTimer;
  }, [isLoading, clearTimer]);

  const startSizing = React.useCallback((p: RecommendParams) => {
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    // Calculate answers the sizing question on its own. A frontier from an
    // earlier Pareto run would describe a different action, so it is discarded
    // rather than left beside a result it was not collated into.
    if (frontierAbortRef.current) frontierAbortRef.current.abort();
    frontierAbortRef.current = null;

    const requestBody = requestBodyFor(p);

    setParams(p);
    setRunMode('sizing');
    setIsLoading(true);
    setResult(null);
    setError(null);
    setErrorCode(null);
    setDebugRequest(requestBody);
    setDebugResponse(null);
    setDebugStatus(null);
    setDebugDuration(null);
    setFrontier({ status: 'idle' });

    const t0 = performance.now();

    const run = async () => {
      try {
        const res = await fetch('/api/recommend', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setDebugStatus(res.status);
        if (!res.ok) {
          const data = await res.json().catch(() => null) as Record<string, unknown> | null;
          const error = data?.error as Record<string, unknown> | undefined;
          if (!controller.signal.aborted) {
            setDebugResponse(data ?? { status: res.status });
            setError(typeof error?.message === 'string' ? error.message : `Recommendation request failed (${res.status})`);
            setErrorCode(typeof error?.code === 'string' ? error.code : 'NETWORK_ERROR');
            setDebugDuration(Math.round(performance.now() - t0));
          }
          return;
        }
        const response = await readRecommendStream(res);
        // `reset` may have aborted the request after the stream finished
        // reading. Do not publish a result for a run the user already discarded.
        if (controller.signal.aborted) return;
        setDebugResponse(response as unknown as Record<string, unknown>);
        setDebugDuration(Math.round(performance.now() - t0));
        if (response.status === 'failed') {
          setError(response.error.message);
          setErrorCode(response.error.code);
          return;
        }
        setResult(response);
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setDebugDuration(Math.round(performance.now() - t0));
        setError(err instanceof Error ? err.message : 'Network error');
        setErrorCode('NETWORK_ERROR');
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    };
    void run();
  }, []);

  const startPareto = React.useCallback((p: RecommendParams) => {
    if (abortRef.current) abortRef.current.abort();
    if (frontierAbortRef.current) frontierAbortRef.current.abort();
    const sizingController = new AbortController();
    const frontierController = new AbortController();
    abortRef.current = sizingController;
    frontierAbortRef.current = frontierController;

    // One click asks two questions of the same workload: the sizing
    // recommendation (which configuration to deploy) and the sweep (how that
    // workload trades throughput against GPU efficiency). They run
    // concurrently and both answers are kept, so the recommendation can be
    // collated into the frontier it belongs on.
    const requestBody = requestBodyFor(p);
    const frontierBody = buildFrontierRequest(requestBody);

    setParams({ ...p, pareto: true });
    setRunMode('pareto');
    setIsLoading(true);
    setResult(null);
    setError(null);
    setErrorCode(null);
    setDebugRequest([requestBody, frontierBody]);
    setDebugResponse(null);
    setDebugStatus(null);
    setDebugDuration(null);
    setFrontier({ status: 'loading' });

    const t0 = performance.now();
    let sizingDebug: Record<string, unknown> | null = null;
    let frontierDebug: Record<string, unknown> | null = null;
    const statuses: number[] = [];

    const sizing = (async () => {
      try {
        const res = await fetch('/api/recommend', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
          body: JSON.stringify(requestBody),
          signal: sizingController.signal,
        });
        statuses.push(res.status);
        if (sizingController.signal.aborted) return;
        if (!res.ok) {
          const data = await res.json().catch(() => null) as Record<string, unknown> | null;
          const error = data?.error as Record<string, unknown> | undefined;
          if (sizingController.signal.aborted) return;
          sizingDebug = data ?? { status: res.status };
          setError(typeof error?.message === 'string' ? error.message : `Recommendation request failed (${res.status})`);
          setErrorCode(typeof error?.code === 'string' ? error.code : 'NETWORK_ERROR');
          return;
        }
        const response = await readRecommendStream(res);
        if (sizingController.signal.aborted) return;
        sizingDebug = response as unknown as Record<string, unknown>;
        if (response.status === 'failed') {
          setError(response.error.message);
          setErrorCode(response.error.code);
          return;
        }
        setResult(response);
      } catch (err: unknown) {
        if (sizingController.signal.aborted) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Network error');
        setErrorCode('NETWORK_ERROR');
      }
    })();

    const sweep = fetchFrontier(frontierBody, frontierController.signal)
      .then(response => {
        statuses.push(200);
        if (frontierController.signal.aborted) return;
        setFrontier({
          status: 'ready',
          candidates: response.candidates,
          views: response.views,
          sweep: response.sweep,
          // Each evaluated candidate carries its own command, so the frontier
          // rows can copy the one that produced their figures.
          replay: response.debug,
          // The sizing half runs beside the sweep; its record is joined when
          // the result is collated, so the projected row can save that run.
          sizingReplay: null,
        });
        // Keep the replay record with the payload the panel reads, so it can
        // show the commands that reproduce each half beside the responses.
        frontierDebug = {
          candidates: response.candidates,
          views: response.views,
          sweep: response.sweep,
          debug: response.debug,
        };
      })
      .catch((err: unknown) => {
        if (frontierController.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Pareto sweep failed';
        setFrontier({ status: 'error', message });
        if (err instanceof FrontierRequestError) {
          statuses.push(err.status);
          frontierDebug = err.body && typeof err.body === 'object'
            ? err.body as Record<string, unknown>
            : { error: message };
        } else {
          frontierDebug = { error: message };
        }
      });

    void Promise.allSettled([sizing, sweep]).then(() => {
      const aborted = sizingController.signal.aborted && frontierController.signal.aborted;
      if (aborted) return;
      setIsLoading(false);
      setDebugDuration(Math.round(performance.now() - t0));
      const failed = statuses.find(status => status < 200 || status >= 300);
      setDebugStatus(failed ?? statuses[0] ?? null);
      const responses = [sizingDebug, frontierDebug].filter(
        (response): response is Record<string, unknown> => response !== null,
      );
      setDebugResponse(responses.length > 0 ? responses : null);
    });
  }, []);

  const reset = React.useCallback(() => {
    if (abortRef.current) abortRef.current.abort();
    if (frontierAbortRef.current) frontierAbortRef.current.abort();
    abortRef.current = null;
    frontierAbortRef.current = null;
    setIsLoading(false);
    setRunMode(null);
    setResult(null);
    setError(null);
    setErrorCode(null);
    setElapsed(0);
    setParams(null);
    setDebugRequest(null);
    setDebugResponse(null);
    setDebugStatus(null);
    setDebugDuration(null);
    setFrontier({ status: 'idle' });
  }, []);

  // The sweep and the sizing recommendation arrive independently. Collating
  // them on read keeps the recommendation on the frontier whenever it lands,
  // without a second state write racing the sweep. The sizing response's
  // replay record rides along, so the projected row can save the run that
  // produced it.
  const displayedFrontier = React.useMemo<FrontierState>(
    () => frontier.status === 'ready'
      ? {
          ...frontier,
          candidates: collateRecommendation(frontier.candidates, result),
          sizingReplay: result?.debug ?? null,
        }
      : frontier,
    [frontier, result],
  );

  const value = React.useMemo<RecommendState>(
    () => ({ params, runMode, isLoading, result, error, errorCode, elapsed, debugRequest, debugResponse, debugStatus, debugDuration, frontier: displayedFrontier, startSizing, startPareto, reset }),
    [params, runMode, isLoading, result, error, errorCode, elapsed, debugRequest, debugResponse, debugStatus, debugDuration, displayedFrontier, startSizing, startPareto, reset]
  );

  return (
    <RecommendContext.Provider value={value}>
      {children}
    </RecommendContext.Provider>
  );
}

export function useRecommend(): RecommendState {
  return React.useContext(RecommendContext);
}
