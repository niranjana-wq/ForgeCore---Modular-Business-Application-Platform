import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { expect, test } from '@playwright/test';
import { createApiApp } from '../../src/app-server.ts';
import { setSupabaseAdminForTest } from '../../src/lib/supabase-admin.ts';
import { InMemorySupabase } from '../helpers/mock-supabase.ts';

let server: http.Server;
let baseUrl = '';
const mockDb = new InMemorySupabase();

test.beforeAll(async () => {
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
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
  setSupabaseAdminForTest(null);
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

  test('authenticated user switches org, creates LeadFlow lead, advances stage, and views audit log', async ({
    page,
  }) => {
    const seeded = mockDb.seedUserAndSignIn('e2e-owner@forgecore.test', 'Password1234!', 'E2E Owner');
    const supabaseUser = {
      id: seeded.uid,
      aud: 'authenticated',
      role: 'authenticated',
      email: 'e2e-owner@forgecore.test',
      email_confirmed_at: new Date().toISOString(),
      user_metadata: { full_name: 'E2E Owner' },
      app_metadata: { provider: 'email' },
      created_at: new Date().toISOString(),
    };

    await page.route('**/api/v1/auth/config', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configured: true,
          supabaseUrl: baseUrl,
          supabaseAnonKey: 'e2e-anon-key',
        }),
      });
    });

    await page.route('**/auth/v1/token*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: seeded.token,
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: 'e2e-refresh-token',
          user: supabaseUser,
        }),
      });
    });

    await page.route('**/auth/v1/user', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(supabaseUser),
      });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(baseUrl);

    await page.locator('input[type="email"]').fill('e2e-owner@forgecore.test');
    await page.locator('input[type="password"]').fill('Password1234!');
    await page.getByRole('button', { name: 'Sign in to ForgeCore' }).click();

    // Wait for workspace shell & org switcher after /api/v1/me loads memberships
    const orgSwitcher = page.locator('#org-switcher');
    await expect(orgSwitcher).toBeVisible();

    // Switch to the LeadFlow Sandbox organization
    const leadOrgValue = await orgSwitcher.evaluate((el) => {
      const select = el as HTMLSelectElement;
      const opt = Array.from(select.options).find((o) => /leadflow/i.test(o.text));
      return opt?.value ?? '';
    });
    expect(leadOrgValue).not.toBe('');
    await orgSwitcher.selectOption(leadOrgValue);
    const refreshButton = page.getByRole('button', { name: /refresh/i });
    await expect(refreshButton).toBeEnabled();

    // Navigate to Variations & Records and create a LeadFlow lead
    await page.getByRole('button', { name: 'Variations & Records' }).click();
    await page.getByRole('button', { name: 'New Record' }).click();
    await page.locator('#rec-mod').selectOption('variation.leadflow');
    await page.locator('#rec-title').fill('E2E Furnace Replacement');
    await page.getByRole('button', { name: 'Create Lead' }).click();

    await expect(page.getByText('E2E Furnace Replacement').first()).toBeVisible();
    await expect(refreshButton).toBeEnabled();

    // Advance stage from new -> qualified
    const statusSelect = page.locator('select[aria-label="Status for E2E Furnace Replacement"]');
    await statusSelect.selectOption('qualified');
    await expect(statusSelect).toHaveValue('qualified');
    await expect(refreshButton).toBeEnabled();

    // Navigate to Audit & Security and verify audit entries rendered
    await page.getByRole('button', { name: 'Audit & Security' }).click();
    await expect(page.getByText('RECORD_UPDATED').first()).toBeVisible();
    await expect(page.getByText('RECORD_CREATED').first()).toBeVisible();
  });
});

