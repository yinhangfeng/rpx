//! Playwright configuration for the browser parity suite.
//!
//! The suite compares interaction semantics only: the XHR/fetch/SSE request
//! sequence and the DOM state. Static page bodies are covered byte-for-byte by
//! the HTTP harness in tests/parity/pages/, so this suite never screenshots
//! or compares styles.
//!
//! Deliberately serial: every test starts two rpx installations and two real
//! daemons, and the machine's inotify instances are a shared, small quota.

import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './specs',
  testMatch: '**/*.spec.mjs',
  globalSetup: './lib/global-setup.mjs',
  // A scenario boots two daemons and drives two pages; under heavy load an
  // action can wait on the daemon's readiness probe before responding.
  timeout: 300_000,
  expect: { timeout: 15_000 },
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
