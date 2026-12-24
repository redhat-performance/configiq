import { beforeEach, describe, expect, it, vi } from 'vitest';

const add = vi.hoisted(() => vi.fn());
const createCounter = vi.hoisted(() => vi.fn(() => ({ add })));

vi.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: () => ({ createCounter }),
  },
}));

import { recordErrorCode, recordModelRequest } from '../otel-metrics';

describe('OpenTelemetry application metrics', () => {
  beforeEach(() => {
    add.mockClear();
  });

  it('records returned error codes with route and status attributes', () => {
    recordErrorCode('/api/recommend', 'AISIM_TIMEOUT', 504);

    expect(add).toHaveBeenCalledWith(1, {
      'http.route': '/api/recommend',
      'http.response.status_code': 504,
      'error.code': 'AISIM_TIMEOUT',
    });
  });

  it('keeps the deployment service\'s own codes distinct instead of recording them as unknown', () => {
    for (const code of [
      'AIMANIFESTS_NOT_CONFIGURED',
      'AIMANIFESTS_TIMEOUT',
      'AIMANIFESTS_UNAVAILABLE',
      'AIMANIFESTS_INVALID_RESPONSE',
    ]) {
      add.mockClear();
      recordErrorCode('/api/deploy', code, 503);

      expect(add).toHaveBeenCalledWith(1, expect.objectContaining({ 'error.code': code }));
    }
  });

  it('adds a bounded model category for recommendation errors', () => {
    recordErrorCode('/api/recommend', 'AISIM_TIMEOUT', 504, 'Qwen/Qwen3-32B');

    expect(add).toHaveBeenLastCalledWith(1, {
      'http.route': '/api/recommend',
      'http.response.status_code': 504,
      'error.code': 'AISIM_TIMEOUT',
      'model.category': 'qwen',
    });
  });

  it('records recommendation requests by model', () => {
    recordModelRequest('recommend', 'meta-llama/Llama-3.1-8B-Instruct');

    expect(add).toHaveBeenCalledWith(1, {
      'model.category': 'other',
    });
  });

  it('uses unknown for missing model names', () => {
    recordModelRequest('predict', '  ');

    expect(add).toHaveBeenCalledWith(1, { 'model.category': 'other' });
  });

  it('records route-specific errors without a model as other', () => {
    recordErrorCode('/api/predict', 'INVALID_REQUEST', 400);

    expect(add).toHaveBeenLastCalledWith(1, {
      'http.route': '/api/predict',
      'http.response.status_code': 400,
      'error.code': 'INVALID_REQUEST',
      'model.category': 'other',
    });
  });
});
