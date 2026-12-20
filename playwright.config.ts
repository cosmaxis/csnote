import { defineConfig } from '@playwright/test';

// Dedicated port so the e2e server never collides with a developer's `npm run dev` on 3000.
const port = 3100;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // Flaky tests are treated as failures: no retry masking.
  retries: 0,
  reporter: 'list',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL,
    // Desktop-class viewport: the sidebar is lg+ and some editor labels are sm+/2xl+.
    viewport: { width: 1680, height: 1050 },
    trace: 'retain-on-failure',
  },
  webServer: {
    // Dev mode: Express 5 + Vite middleware, exactly as `npm run dev` serves the app.
    // No DATABASE_URL/Firebase secrets are needed: the server boots without them and the
    // workspace is local-first (IndexedDB) when signed out.
    command: 'npm run dev',
    url: baseURL,
    env: { PORT: String(port) },
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
