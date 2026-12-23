import { z } from 'zod';

const measurements = z.object({
  throughput: z.number().nullable(), ttft: z.number().nullable(), itl: z.number().nullable(),
});

const deploymentFields = z.object({
  name: z.string(), uri: z.string(), displayName: z.string(), description: z.string(),
});
export type DeploymentFields = z.infer<typeof deploymentFields>;

export const recipeSchema = z.object({
  newer: z.boolean().optional(),
  defaults: deploymentFields.nullish(),
  sourceSha: z.string().nullish(), path: z.string().nullish(),
  precision: z.string().nullish(),
  entryId: z.string(), recipe: z.string(), model: z.string(), checkpoint: z.string(),
  platform: z.string(), scope: z.string(), maturity: z.string(),
  decision: z.enum(['compatible', 'compatible_with_warnings', 'unsupported', 'incompatible', 'indeterminate']),
  suggested: z.boolean(), deployable: z.boolean(),
  reasons: z.array(z.object({ role: z.string(), message: z.string(), code: z.string() })),
  configuration: z.string(), servingArgs: z.string(), notes: z.string(),
  sourceManifest: z.string().nullable().optional(),
  benchmarks: z.array(measurements.extend({
    profile: z.string().nullish(),
    harness: z.string().optional(), tested: z.string().optional(), completeness: z.string().optional(),
    path: z.string().nullish(),
    sweep: z.array(measurements.extend({ concurrency: z.number(), failed: z.number().nullish() })).optional(),
    run: z.string(), hardware: z.string(), attribution: z.string(),
    concurrency: z.number().nullable(),
  })),
});
export type RecipeResult = z.infer<typeof recipeSchema>;
