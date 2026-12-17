import fs from 'node:fs';
import { chromium, defineConfig } from '@playwright/test';

const fallbackChrome = '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell';
const defaultChrome = chromium.executablePath();
const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  (fs.existsSync(defaultChrome) ? undefined : fs.existsSync(fallbackChrome) ? fallbackChrome : undefined);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  use: {
    headless: true,
    launchOptions: executablePath ? { executablePath } : undefined,
  },
});
