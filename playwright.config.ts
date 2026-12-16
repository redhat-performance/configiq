import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? 'https://configiq.io'

// The drift classifier reads this report to tell a case that ran across a
// deployment change from one that failed on its own.
const jsonReport = process.env.PLAYWRIGHT_JSON_REPORT

export default defineConfig({
  testDir: './e2e',
  // The smoke suite and the embedded-deployment suite each need their own app
  // instance and configuration, so they run under their own configs.
  testIgnore: ['**/smoke.spec.ts', 'embedded/**'],
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [
    ['list'],
    ...(process.env.CI ? [['html', { open: 'never' }] as const] : []),
    ...(jsonReport ? [['json', { outputFile: jsonReport }] as const] : []),
  ],
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    actionTimeout: 15_000,
    screenshot: 'only-on-failure',
    trace: 'on-first-retry',
  },
})
