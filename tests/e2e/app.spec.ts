import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { expect, test } from '@playwright/test';
import { createApiApp } from '../../src/app-server.ts';

let server: http.Server;
let baseUrl = '';

test.beforeAll(async () => {
  const app = createApiApp();
  const distDir = path.resolve(process.cwd(), 'dist');
  app.use(express.static(distDir));
  app.use((_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

test.afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test.describe('ForgeCore Browser E2E, Responsive & Accessibility Journeys', () => {
  test('renders auth landing, toggles dark/light theme, and supports keyboard navigation', async ({ page }) => {
    await page.goto(baseUrl);
    await expect(page.getByText('ForgeCore').first()).toBeVisible();

    await page.keyboard.press('Tab');
    const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
    expect(['BUTTON', 'INPUT', 'A', 'SELECT']).toContain(activeTag);

    const themeBtn = page.getByRole('button', { name: /theme|dark|light/i });
    if ((await themeBtn.count()) > 0) {
      const hadDarkBefore = await page.evaluate(() => document.documentElement.classList.contains('dark'));
      await themeBtn.first().click();
      const hasDarkAfter = await page.evaluate(() => document.documentElement.classList.contains('dark'));
      expect(hasDarkAfter).not.toBe(hadDarkBefore);
    }
  });

  test('renders cleanly across 360px mobile, 768px tablet, and 1280px desktop viewports without horizontal overflow', async ({
    page,
  }) => {
    for (const viewport of [
      { width: 360, height: 800 },
      { width: 768, height: 1024 },
      { width: 1280, height: 800 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto(baseUrl);
      await expect(page.getByText('ForgeCore').first()).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
      );
      expect(overflow).toBe(false);
    }
  });

  test('API health, OpenAPI 3.1 spec, and JSON 401 guard are reachable from browser context', async ({
    request,
  }) => {
    const live = await request.get(`${baseUrl}/api/v1/health/live`);
    expect(live.status()).toBe(200);

    const spec = await request.get(`${baseUrl}/api/v1/openapi.json`);
    expect(spec.status()).toBe(200);
    const json = (await spec.json()) as { openapi: string };
    expect(json.openapi).toBe('3.1.0');

    const metrics = await request.get(`${baseUrl}/api/v1/metrics`);
    expect(metrics.status()).toBe(200);
    const metricsJson = (await metrics.json()) as { backgroundWorkerSweepEnabled: boolean };
    expect(metricsJson.backgroundWorkerSweepEnabled).toBe(true);

    const me = await request.get(`${baseUrl}/api/v1/me`);
    expect([401, 503]).toContain(me.status());
  });
});
