import { z } from 'zod';
import { operationSchema } from './operations';

export const CHANNEL = 'configiq.rhoai/v1';

export const capabilityRequestSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('capabilities:request'),
  requestId: z.string().uuid(),
}).strict();

export const capabilityResponseSchema = z.object({
  channel: z.literal(CHANNEL),
  type: z.literal('capabilities:response'),
  requestId: z.string().uuid(),
  capabilities: z.object({ deploy: z.boolean() }).strict(),
}).strict();

export type RhoaiCapabilities = z.infer<typeof capabilityResponseSchema>['capabilities'];

export const operationRequestSchema = z.object({
  channel: z.literal(CHANNEL), type: z.literal('deployment:request'),
  requestId: z.string().uuid(), operation: operationSchema,
}).strict();

export const operationResponseSchema = z.object({
  channel: z.literal(CHANNEL), type: z.literal('deployment:response'),
  requestId: z.string().uuid(), result: z.unknown().optional(), error: z.string().optional(),
}).strict();
