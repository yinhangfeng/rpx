//! Playwright configuration for the browser parity suite.
//!
//! Deliberately serial: every test starts two rpx installations and two real
//! daemons, and the machine's inotify instances are a shared, small quota. Two
//! workers are enough to hide browser launch latency without turning a quota
//! problem into a flaky failure.

import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './specs',
  testMatch: '**/*.spec.mjs',
  globalSetup: './lib/global-setup.mjs',
  // A scenario can legitimately wait ~30s for a daemon to boot; the whole suite
  // stays well under this even when it fails.
  timeout: 180_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI
    ? [['line'], ['json', { outputFile: '../../../target/parity/browser/report.json' }]]
    : [['list']],
  outputDir: '../../../target/parity/browser/test-results',
  use: {
    ...devices['Desktop Chrome'],
    // The suite runs its own browsers so it can pass host-resolver rules; these
    // options only document the defaults a spec inherits.
    trace: process.env.RPX_PARITY_TRACE ? 'retain-on-failure' : 'off',
    video: 'off',
    screenshot: 'off',
  },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    // WebKit cannot be told to resolve a hostname onto loopback, so the fixture
    // site is unreachable there; opt in explicitly on a machine that has it.
    ...(process.env.RPX_PARITY_WEBKIT ? [{ name: 'webkit', use: { browserName: 'webkit' } }] : []),
  ],
})