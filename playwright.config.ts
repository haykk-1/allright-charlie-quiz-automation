import { defineConfig, devices } from '@playwright/test';

const BASE_URL = process.env.BASE_URL ?? 'https://stage.allright.com';

export default defineConfig({
  testDir: './tests',
  // The funnel is ~21 screens of network-bound SPA transitions.
  timeout: 5 * 60_000,
  expect: { timeout: 15_000 },

  // Every completed run creates a real user and a real booking on stage, so
  // never let a flake-retry silently triple that. One retry in CI only.
  retries: process.env.CI ? 1 : 0,
  // Registration is keyed on a unique phone; parallel workers are safe, but
  // keep it low to stay polite to a shared staging environment.
  workers: process.env.CI ? 2 : 1,
  forbidOnly: !!process.env.CI,

  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never' }], ['json', { outputFile: 'results/results.json' }]]
    : [['list'], ['html', { open: 'never' }]],

  use: {
    baseURL: BASE_URL,
    locale: 'uk-UA',
    timezoneId: 'Europe/Kyiv',
    viewport: { width: 1280, height: 900 },
    actionTimeout: 15_000,
    navigationTimeout: 60_000,
    // Diagnosing a funnel that changes weekly is impossible without artefacts.
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },

  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // The quiz is overwhelmingly paid mobile traffic — that is the shape that
    // actually earns money, so it is a first-class target, not an afterthought.
    { name: 'mobile-safari', use: { ...devices['iPhone 13'] } },
  ],
});
