import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  ARTCRAFT_MANIFEST,
  canTransitionArtCraftStage,
  transitionArtCraftStage,
} from '../apps/artcraft/src/index.ts';
import { createApiApp } from '../src/app-server.ts';
import { setAiExtractorForTest } from '../src/core/ai-extractor.ts';
import { setSupabaseAdminForTest } from '../src/lib/supabase-admin.ts';
import { InMemorySupabase } from './helpers/mock-supabase.ts';

async function startTestServer(db: InMemorySupabase) {
  setSupabaseAdminForTest(db.asSupabaseClient());
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve) => {
        setAiExtractorForTest(null);
        setSupabaseAdminForTest(null);
        server.close(() => resolve());
      }),
  };
}

test('M5: ArtCraft standalone module & Migration 016 exist with valid stage machine', async () => {
  assert.equal(ARTCRAFT_MANIFEST.id, 'variation.artcraft');
  assert.equal(canTransitionArtCraftStage('concept', 'sketch'), true);
  assert.equal(canTransitionArtCraftStage('concept', 'approved'), false);

  const transitioned = transitionArtCraftStage(
    {
      id: 'proj-1',
      organizationId: 1,
      title: 'Packaging Concept',
      stage: 'concept',
      medium: 'Print Packaging',
    },
    'sketch',
  );
  assert.equal(transitioned.stage, 'sketch');

  const m16Up = await fs.readFile(
    path.resolve(process.cwd(), 'supabase/migrations/016_m5_artcraft_profile.sql'),
    'utf8',
  );
  const m16Down = await fs.readFile(
    path.resolve(process.cwd(), 'supabase/migrations/016_m5_artcraft_profile.down.sql'),
    'utf8',
  );
  assert.match(m16Up, /variation\.artcraft/i);
  assert.match(m16Up, /artcraft\.publish/i);
  assert.match(m16Down, /delete from public\.tenant_modules where module_key = 'variation\.artcraft'/i);
});

test('M5: ArtCraft studio organization lifecycle, stage transitions, RBAC, and AI brief capture', async () => {
  const db = new InMemorySupabase();
  const owner = db.seedUserAndSignIn('art-owner@studio.dev', 'Password1234!', 'Studio Director');
  const operator = db.seedUserAndSignIn('designer@studio.dev', 'Password1234!', 'Lead Designer');
  const viewer = db.seedUserAndSignIn('guest@studio.dev', 'Password1234!', 'External Guest');
  const { baseUrl, close } = await startTestServer(db);

  setAiExtractorForTest(async () => ({
    rawTranscript: 'Voice brief: Botanical illustration label set for Winter Solstice blend.',
    extractedTitle: 'Solstice Blend Label Set',
    extractedStatus: 'concept',
    extractedDataJson: {
      medium: 'Digital Illustration',
      dimensions: '2400x1600px CMYK',
    },
    confidence: 0.94,
    modelUsed: 'gemini-3.5-transcribe+gemini-4-hydrogen',
  }));

  try {
    // 1. Provision an organization with appProfile = 'artcraft'
    const orgRes = await fetch(`${baseUrl}/api/v1/organizations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Atelier Horizon', appProfile: 'artcraft' }),
    });
    assert.equal(orgRes.status, 201);
    const orgBody = (await orgRes.json()) as { organization: { id: number; appProfile: string } };
    assert.equal(orgBody.organization.appProfile, 'artcraft');
    const orgId = orgBody.organization.id;

    const ownerHdrs = {
      Authorization: `Bearer ${owner.token}`,
      'X-Organization-Id': String(orgId),
      'Content-Type': 'application/json',
    };

    // Starter module & starter studio project seeded automatically
    const modRes = await fetch(`${baseUrl}/api/v1/tenants/modules`, { headers: ownerHdrs });
    const modBody = (await modRes.json()) as { modules: { moduleKey: string; enabled: boolean }[] };
    const artMod = modBody.modules.find((m) => m.moduleKey === 'variation.artcraft');
    assert.ok(artMod?.enabled, 'variation.artcraft should be enabled by default for artcraft profile');

    // Invite operator and viewer
    const rolesRes = await fetch(`${baseUrl}/api/v1/tenants/roles`, { headers: ownerHdrs });
    assert.equal(rolesRes.status, 200);
    const roles = ((await rolesRes.json()) as { roles: { id: number; key: string }[] }).roles;
    const operatorRoleId = roles.find((r) => r.key === 'operator')!.id;
    const viewerRoleId = roles.find((r) => r.key === 'viewer')!.id;

    const invOpRes = await fetch(`${baseUrl}/api/v1/tenants/memberships`, {
      method: 'POST',
      headers: ownerHdrs,
      body: JSON.stringify({ email: 'designer@studio.dev', displayName: 'Lead Designer', roleId: operatorRoleId }),
    });
    assert.equal(invOpRes.status, 201);

    const invViewerRes = await fetch(`${baseUrl}/api/v1/tenants/memberships`, {
      method: 'POST',
      headers: ownerHdrs,
      body: JSON.stringify({ email: 'guest@studio.dev', displayName: 'External Guest', roleId: viewerRoleId }),
    });
    assert.equal(invViewerRes.status, 201);

    // Claim invited memberships on /me (verified email users activate automatically)
    const opMeRes = await fetch(`${baseUrl}/api/v1/me`, {
      headers: { Authorization: `Bearer ${operator.token}` },
    });
    assert.equal(opMeRes.status, 200);
    const viewerMeRes = await fetch(`${baseUrl}/api/v1/me`, {
      headers: { Authorization: `Bearer ${viewer.token}` },
    });
    assert.equal(viewerMeRes.status, 200);

    const opHdrs = {
      Authorization: `Bearer ${operator.token}`,
      'X-Organization-Id': String(orgId),
      'Content-Type': 'application/json',
    };
    const viewerHdrs = {
      Authorization: `Bearer ${viewer.token}`,
      'X-Organization-Id': String(orgId),
      'Content-Type': 'application/json',
    };

    // Viewer lacks artcraft.read -> blocked from querying variation.artcraft
    const viewerArtRes = await fetch(
      `${baseUrl}/api/v1/tenants/records?moduleKey=variation.artcraft`,
      { headers: viewerHdrs },
    );
    assert.equal(viewerArtRes.status, 403);

    // Operator creates a studio project in default 'concept' stage
    const createRes = await fetch(`${baseUrl}/api/v1/tenants/records`, {
      method: 'POST',
      headers: opHdrs,
      body: JSON.stringify({
        moduleKey: 'variation.artcraft',
        title: 'Solstice Coffee Key Visual',
        dataJson: {
          medium: 'Print Packaging',
          dimensions: '1800x2400px 300dpi',
          clientEmail: 'brand@solstice.example',
        },
      }),
    });
    assert.equal(createRes.status, 201);
    const created = ((await createRes.json()) as { record: { id: number; status: string } }).record;
    assert.equal(created.status, 'concept');

    // Invalid workflow jump concept -> approved is blocked with 422 (or 403 without artcraft.publish for operator; owner tests 422)
    const invalidJumpRes = await fetch(`${baseUrl}/api/v1/tenants/records/${created.id}`, {
      method: 'PATCH',
      headers: ownerHdrs,
      body: JSON.stringify({ status: 'approved' }),
    });
    assert.equal(invalidJumpRes.status, 422);

    // Valid progression: concept -> sketch -> in_production -> client_review (by operator)
    for (const nextStage of ['sketch', 'in_production', 'client_review']) {
      const stepRes = await fetch(`${baseUrl}/api/v1/tenants/records/${created.id}`, {
        method: 'PATCH',
        headers: opHdrs,
        body: JSON.stringify({ status: nextStage }),
      });
      assert.equal(stepRes.status, 200);
    }

    // Operator lacks artcraft.publish -> blocked from marking 'approved' or deleting
    const opApproveRes = await fetch(`${baseUrl}/api/v1/tenants/records/${created.id}`, {
      method: 'PATCH',
      headers: opHdrs,
      body: JSON.stringify({ status: 'approved' }),
    });
    assert.equal(opApproveRes.status, 403);

    const opDeleteRes = await fetch(`${baseUrl}/api/v1/tenants/records/${created.id}`, {
      method: 'DELETE',
      headers: opHdrs,
    });
    assert.equal(opDeleteRes.status, 403);

    // Owner has artcraft.publish -> approves project cleanly
    const ownerApproveRes = await fetch(`${baseUrl}/api/v1/tenants/records/${created.id}`, {
      method: 'PATCH',
      headers: ownerHdrs,
      body: JSON.stringify({ status: 'approved' }),
    });
    assert.equal(ownerApproveRes.status, 200);
    assert.equal(((await ownerApproveRes.json()) as { record: { status: string } }).record.status, 'approved');

    // M3 AI Capture + Human Review targeting variation.artcraft
    const aiExtractRes = await fetch(`${baseUrl}/api/v1/tenants/ai/extract`, {
      method: 'POST',
      headers: opHdrs,
      body: JSON.stringify({
        sourceType: 'text_note',
        targetModuleKey: 'variation.artcraft',
        textInput: 'Winter Solstice botanical illustration packaging labels',
      }),
    });
    assert.equal(aiExtractRes.status, 201);
    const reviewId = ((await aiExtractRes.json()) as { reviewItem: { id: number } }).reviewItem.id;

    const aiApproveRes = await fetch(`${baseUrl}/api/v1/tenants/ai/reviews/${reviewId}/approve`, {
      method: 'POST',
      headers: opHdrs,
      body: JSON.stringify({}),
    });
    assert.equal(aiApproveRes.status, 200);
    const aiApproveBody = (await aiApproveRes.json()) as {
      record: { moduleKey: string; title: string; status: string };
    };
    assert.equal(aiApproveBody.record.moduleKey, 'variation.artcraft');
    assert.equal(aiApproveBody.record.title, 'Solstice Blend Label Set');
    assert.equal(aiApproveBody.record.status, 'concept');

    // Cross-milestone RBAC regression: viewer cannot leak variation.artcraft via GET /sync/pull or POST /ai/extract
    const viewerPullRes = await fetch(`${baseUrl}/api/v1/tenants/sync/pull`, { headers: viewerHdrs });
    assert.equal(viewerPullRes.status, 200);
    const viewerPullBody = (await viewerPullRes.json()) as { records: { moduleKey: string }[] };
    assert.equal(
      viewerPullBody.records.some((r) => r.moduleKey === 'variation.artcraft'),
      false,
      'Viewer lacking artcraft.read must not receive variation.artcraft records in /sync/pull',
    );

    const viewerAiRes = await fetch(`${baseUrl}/api/v1/tenants/ai/extract`, {
      method: 'POST',
      headers: viewerHdrs,
      body: JSON.stringify({
        sourceType: 'text_note',
        targetModuleKey: 'variation.artcraft',
        textInput: 'Unauthorized brief attempt',
      }),
    });
    assert.equal(viewerAiRes.status, 403);

    // Offline sync/push create targeting variation.artcraft defaults status to 'concept'
    const offlineArtSyncRes = await fetch(`${baseUrl}/api/v1/tenants/sync/push`, {
      method: 'POST',
      headers: opHdrs,
      body: JSON.stringify({
        deviceId: 'studio-ipad-1',
        mutations: [
          {
            clientMutationId: 'mut-artcraft-offline-1',
            operation: 'create',
            moduleKey: 'variation.artcraft',
            title: 'Offline Botanical Packaging Sketch',
            dataJson: { medium: 'Print Packaging', dimensions: '1200x1200px' },
          },
        ],
      }),
    });
    assert.equal(offlineArtSyncRes.status, 200);
    const offlineArtBody = (await offlineArtSyncRes.json()) as {
      applied: { record: { moduleKey: string; status: string } }[];
      errors: unknown[];
    };
    assert.equal(offlineArtBody.errors.length, 0);
    assert.equal(offlineArtBody.applied.length, 1);
    assert.equal(offlineArtBody.applied[0].record.moduleKey, 'variation.artcraft');
    assert.equal(offlineArtBody.applied[0].record.status, 'concept');
  } finally {
    await close();
  }
});
