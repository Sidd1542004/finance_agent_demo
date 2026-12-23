// Playwright Test settings for the rehearsal. The BASE check runs here, before
// anything else; the server check (not Production) runs in lib/preflight.js.
import { defineConfig } from '@playwright/test';
import { loadEnvFile, baseProblem, refuse, extraHeaders } from './lib/env.js';

loadEnvFile();
const problem = baseProblem(process.env.BASE);
if (problem) refuse(problem);

export default defineConfig({
  testDir: '.',
  testMatch: 'rehearsal.spec.js',
  globalSetup: './lib/preflight.js',
  outputDir: 'results/artifacts',
  // One long test: every role's steps in the rehearsal's order, each step recorded.
  timeout: 45 * 60 * 1000,
  expect: { timeout: 15000 },
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { outputFolder: 'results/html-report', open: 'never' }]],
  use: {
    baseURL: process.env.BASE,
    actionTimeout: 30000,
    navigationTimeout: 90000,
    viewport: { width: 1280, height: 900 },
    // The Vercel protection bypass on every request of every browser context (none when no token is set).
    extraHTTPHeaders: extraHeaders(),
  },
});
