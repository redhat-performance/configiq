import { defineConfig, devices } from '@playwright/test'

/**
 * The embedded-deployment suite.
 *
 * It runs against a production build because the site is served inside a
 * dashboard iframe and the dashboard origin is runtime configuration
 * (`CONFIGIQ_EMBED_ORIGINS`); `npm run test:e2e:embedded` builds first. A dev
 * server would also answer `/_next/*` differently to the proxied host.
 *
 * One worker: the harness binds fixed ports and owns one app instance, so test
 * files run in sequence.
 */
const appURL = 'http://127.0.0.1:3200'

export default defineConfig({
  testDir: './e2e/embedded',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report/embedded', open: 'never' }],
  ],
  outputDir: 'test-results/embedded',
  use: {
    ...devices['Desktop Chrome'],
    // The framed app is a fixed-size iframe, so keep the window larger than it:
    // a modal whose footer sits outside the browser viewport cannot be clicked.
    viewport: { width: 1440, height: 900 },
    // The harness makes its own certificate at start-up.
    ignoreHTTPSErrors: true,
    actionTimeout: 15_000,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    // `next start` prints a warning about `output: 'standalone'` and then
    // serves the build normally; the standalone `server.js` would need the
    // static assets copied beside it, which is extra setup for the same bytes.
    command: 'npm run start -- --hostname 127.0.0.1 --port 3200',
    url: `${appURL}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      // The one origin allowed to frame this deployment. It is the dashboard
      // origin the harness serves.
      CONFIGIQ_EMBED_ORIGINS: 'https://localhost:9443',
    },
  },
})
