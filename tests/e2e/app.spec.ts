import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { expect, test, type Page } from '@playwright/test';
import { createApiApp } from '../../src/app-server.ts';
import { setAiExtractorForTest } from '../../src/core/ai-extractor.ts';
import { setSupabaseAdminForTest } from '../../src/lib/supabase-admin.ts';
import { InMemorySupabase } from '../helpers/mock-supabase.ts';

let server: http.Server;
let baseUrl = '';
const mockDb = new InMemorySupabase();

async function signInMockedUser(page: Page, email: string, displayName: string) {
  const seeded = mockDb.seedUserAndSignIn(email, 'Password1234!', displayName);
  const supabaseUser = {
    id: seeded.uid,
    aud: 'authenticated',
    role: 'authenticated',
    email,
    email_confirmed_at: new Date().toISOString(),
    user_metadata: { full_name: displayName },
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

  await page.goto(baseUrl);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill('Password1234!');
  await page.getByRole('button', { name: 'Sign in to ForgeCore' }).click();
  await expect(page.locator('#org-switcher')).toBeVisible();
  return seeded;
}

test.beforeAll(async () => {
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  setAiExtractorForTest(async (req) => ({
    rawTranscript: req.textInput || 'Extracted brief for Winter Packaging Suite',
    extractedTitle: 'Winter Packaging Suite',
    extractedStatus: req.moduleSpec.statuses[0] ?? 'open',
    extractedDataJson: { summary: 'Captured in E2E browser flow' },
    confidence: 0.91,
    modelUsed: 'gemini-4-hydrogen',
  }));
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
  setAiExtractorForTest(null);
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

  test('API health, OpenAPI 3.1 spec, observability metrics, and PWA manifest/SW assets are reachable', async ({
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

    const manifestRes = await request.get(`${baseUrl}/manifest.webmanifest`);
    expect(manifestRes.status()).toBe(200);
    const manifest = (await manifestRes.json()) as {
      name: string;
      display: string;
      icons: { src: string; sizes: string }[];
    };
    expect(manifest.name).toBe('ForgeCore Platform');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);

    for (const icon of manifest.icons) {
      const iconRes = await request.get(`${baseUrl}${icon.src}`);
      expect(iconRes.status()).toBe(200);
    }

    const swRes = await request.get(`${baseUrl}/sw.js`);
    expect(swRes.status()).toBe(200);
  });

  test('authenticated user switches org, creates LeadFlow lead, advances stage, and views audit log', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signInMockedUser(page, 'e2e-owner@forgecore.test', 'E2E Owner');

    const orgSwitcher = page.locator('#org-switcher');
    const leadOrgValue = await orgSwitcher.evaluate((el) => {
      const select = el as HTMLSelectElement;
      const opt = Array.from(select.options).find((o) => /leadflow/i.test(o.text));
      return opt?.value ?? '';
    });
    expect(leadOrgValue).not.toBe('');
    await orgSwitcher.selectOption(leadOrgValue);
    const refreshButton = page.getByRole('button', { name: /refresh/i });
    await expect(refreshButton).toBeEnabled();

    await page.getByRole('button', { name: 'Variations & Records' }).click();
    await page.getByRole('button', { name: 'New Record' }).click();
    await page.locator('#rec-mod').selectOption('variation.leadflow');
    await page.locator('#rec-title').fill('E2E Furnace Replacement');
    await page.getByRole('button', { name: 'Create Lead' }).click();

    await expect(page.getByText('E2E Furnace Replacement').first()).toBeVisible();
    await expect(refreshButton).toBeEnabled();

    const statusSelect = page.locator('select[aria-label="Status for E2E Furnace Replacement"]');
    await statusSelect.selectOption('qualified');
    await expect(statusSelect).toHaveValue('qualified');
    await expect(refreshButton).toBeEnabled();

    await page.getByRole('button', { name: 'Audit & Security' }).click();
    await expect(page.getByRole('cell', { name: 'RECORD_UPDATED' }).first()).toBeVisible();
    await expect(page.getByRole('cell', { name: 'RECORD_CREATED' }).first()).toBeVisible();
  });

  test('Phase-2 E2E: offline IndexedDB queue, reconnect delta sync, device pairing, AI review, and ArtCraft mobile view', async ({
    context,
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signInMockedUser(page, 'e2e-phase2@forgecore.test', 'Phase2 Director');

    // 1. Offline IndexedDB mutation queuing & reconnect delta sync
    await page.getByRole('button', { name: 'Variations & Records' }).click();
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await expect(page.getByText(/Offline/i).first()).toBeVisible();

    await page.getByRole('button', { name: 'New Record' }).click();
    await page.locator('#rec-title').fill('Offline IndexedDB Task');
    await page.getByRole('button', { name: /Create /i }).click();
    await expect(page.getByText('Offline IndexedDB Task').first()).toBeVisible();

    await page.getByRole('button', { name: 'Sync & Devices' }).click();
    await expect(page.getByText('Offline IndexedDB Task').first()).toBeVisible();

    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByText('Offline queue is empty')).toBeVisible({ timeout: 10000 });

    // 2. Multi-device pairing code generation -> claim -> revoke inside browser UI
    await page.getByRole('button', { name: 'Generate Pairing Code' }).click();
    const codeBadge = page.locator('text=/^[A-Z0-9]{4}-[A-Z0-9]{4}$/').first();
    await expect(codeBadge).toBeVisible();
    const codeText = (await codeBadge.innerText()).trim();
    await page.getByLabel(/Pairing Code/i).fill(codeText);
    await page.getByRole('button', { name: 'Pair This Browser' }).click();
    await expect(page.getByText('paired').first()).toBeVisible();
    await page.getByRole('button', { name: 'Revoke' }).first().click();
    await expect(page.getByText('revoked').first()).toBeVisible();

    // 3. AI Capture (text_note) & Human Review approval in Variations & Records
    await page.getByRole('button', { name: 'Variations & Records' }).click();
    await page.getByRole('button', { name: /AI Capture/i }).click();
    await page.getByLabel(/Capture Input Type/i).selectOption('text_note');
    await page.getByLabel(/Unstructured Field Note/i).fill('Need packaging design sprint next week');
    await page.getByRole('button', { name: /Extract to Review Queue/i }).click();
    await expect(page.getByLabel(/Extracted Title/i).first()).toHaveValue('Winter Packaging Suite');
    await page.getByRole('button', { name: /Approve & Create Record/i }).click();
    await expect(page.getByText('Winter Packaging Suite').first()).toBeVisible();

    // 4. Create ArtCraft Studio org, verify starter project + ArtCraft board + 360px mobile viewport overflow
    await page.getByRole('button', { name: 'Overview' }).click();
    await page.getByRole('button', { name: 'New Organization' }).click();
    await page.locator('#new-org-name').fill('E2E Horizon Atelier');
    await page.locator('#new-org-profile').selectOption('artcraft');
    await page.getByRole('button', { name: 'Provision Tenant' }).click();
    await expect(page.getByRole('heading', { name: 'E2E Horizon Atelier' })).toBeVisible();

    await page.getByRole('button', { name: 'Variations & Records' }).click();
    await expect(page.getByText('Brand Identity System — Horizon Atelier').first()).toBeVisible();
    const artcraftCard = page
      .locator('div')
      .filter({ has: page.getByRole('heading', { name: 'ArtCraft Creative Studio' }) })
      .filter({ has: page.getByRole('button', { name: 'Open Board' }) })
      .last();
    await artcraftCard.getByRole('button', { name: 'Open Board' }).click();
    await expect(page.getByText('Creative Studio Board')).toBeVisible();

    await page.setViewportSize({ width: 360, height: 800 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
    );
    expect(mobileOverflow).toBe(false);
  });
});
