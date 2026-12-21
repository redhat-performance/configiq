import { z } from 'zod';

export const recipeSchema = z.object({
  entryId: z.string(), recipe: z.string(), model: z.string(), checkpoint: z.string(),
  platform: z.string(), scope: z.string(), maturity: z.string(),
  decision: z.enum(['compatible', 'compatible_with_warnings', 'unsupported', 'incompatible', 'indeterminate']),
  suggested: z.boolean(), deployable: z.boolean(),
  reasons: z.array(z.object({ role: z.string(), message: z.string(), code: z.string() })),
  configuration: z.string(), servingArgs: z.string(), notes: z.string(),
  sourceManifest: z.string().nullable().optional(),
  benchmarks: z.array(z.object({
    run: z.string(), hardware: z.string(), attribution: z.string(),
    throughput: z.number().nullable(), ttft: z.number().nullable(), itl: z.number().nullable(),
    concurrency: z.number().nullable(),
  })),
});
export type RecipeResult = z.infer<typeof recipeSchema>;
