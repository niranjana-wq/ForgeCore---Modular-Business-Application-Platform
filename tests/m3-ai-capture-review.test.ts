import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createApiApp } from '../src/app-server.ts';
import { setSupabaseAdminForTest } from '../src/lib/supabase-admin.ts';
import { setAiExtractorForTest } from '../src/core/ai-extractor.ts';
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

test('M3: Migration 014 and strict RLS lockdown exist on disk', async () => {
  const m14Up = await fs.readFile(
    path.resolve(process.cwd(), 'supabase/migrations/014_m3_ai_extraction_and_review.sql'),
    'utf8',
  );
  const m14Down = await fs.readFile(
    path.resolve(process.cwd(), 'supabase/migrations/014_m3_ai_extraction_and_review.down.sql'),
    'utf8',
  );
  assert.match(m14Up, /create table if not exists public\.ai_review_items/i);
  assert.match(m14Up, /revoke all on table public\.ai_review_items from anon, authenticated/i);
  assert.match(m14Down, /drop table if exists public\.ai_review_items/i);
});

test('M3: Missing GEMINI_API_KEY fails closed with 503 AI_NOT_CONFIGURED (never silently mocks)', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  setAiExtractorForTest(null);

  const db = new InMemorySupabase();
  const owner = db.seedUserAndSignIn('m3-nokey@forge.dev', 'Password1234!', 'M3 Owner');
  const { baseUrl, close } = await startTestServer(db);

  try {
    const orgRes = await fetch(`${baseUrl}/api/v1/organizations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'M3 Fail Closed Org', appProfile: 'leadflow' }),
    });
    const orgId = Number(((await orgRes.json()) as { organization: { id: number } }).organization.id);

    const res = await fetch(`${baseUrl}/api/v1/tenants/ai/extract`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${owner.token}`,
        'X-Organization-Id': String(orgId),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sourceType: 'text_note',
        targetModuleKey: 'variation.leadflow',
        textInput: 'Test note without API key',
      }),
    });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'AI_NOT_CONFIGURED');
  } finally {
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    await close();
  }
});

test('M3: Multimodal OCR + Voice extraction stages review queue, enforces human review approve/reject and LeadFlow workflow/RBAC', async () => {
  const db = new InMemorySupabase();
  const owner = db.seedUserAndSignIn('m3-owner@forge.dev', 'Password1234!', 'M3 Owner');
  const { baseUrl, close } = await startTestServer(db);

  setAiExtractorForTest(async (req) => {
    if (req.sourceType === 'ocr_image') {
      return {
        rawTranscript: 'Scanned Quote #442: Lakeside Solar Retrofit ($14,500)',
        extractedTitle: 'Lakeside Solar Retrofit',
        extractedStatus: 'new',
        extractedDataJson: { company: 'Lakeside Solar', estimatedValue: 14500 },
        confidence: 0.93,
        modelUsed: 'gemini-4-hydrogen',
      };
    }
    return {
      rawTranscript: 'Voice memo: Follow up with Oakridge Clinic about HVAC maintenance contract.',
      extractedTitle: 'Oakridge HVAC Contract',
      extractedStatus: 'new',
      extractedDataJson: { company: 'Oakridge Clinic', serviceType: 'HVAC' },
      confidence: 0.89,
      modelUsed: 'gemini-3.5-transcribe+gemini-4-hydrogen',
    };
  });

  try {
    const orgRes = await fetch(`${baseUrl}/api/v1/organizations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'M3 Multimodal Ops', appProfile: 'leadflow' }),
    });
    assert.equal(orgRes.status, 201);
    const orgId = Number(((await orgRes.json()) as { organization: { id: number } }).organization.id);
    const hdrs = {
      Authorization: `Bearer ${owner.token}`,
      'X-Organization-Id': String(orgId),
      'Content-Type': 'application/json',
    };

    // 1. OCR Image capture -> queued as pending_review (no tenant_records created yet)
    const ocrRes = await fetch(`${baseUrl}/api/v1/tenants/ai/extract`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        sourceType: 'ocr_image',
        targetModuleKey: 'variation.leadflow',
        filename: 'quote-442.png',
        mimeType: 'image/png',
        contentBase64: Buffer.from('fake-png-bytes').toString('base64'),
      }),
    });
    assert.equal(ocrRes.status, 201);
    const ocrBody = (await ocrRes.json()) as {
      reviewItem: { id: number; status: string; extractedTitle: string; modelUsed: string };
    };
    assert.equal(ocrBody.reviewItem.status, 'pending_review');
    assert.equal(ocrBody.reviewItem.extractedTitle, 'Lakeside Solar Retrofit');
    assert.equal(ocrBody.reviewItem.modelUsed, 'gemini-4-hydrogen');

    // 2. Voice Audio capture -> queued as pending_review
    const voiceRes = await fetch(`${baseUrl}/api/v1/tenants/ai/extract`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        sourceType: 'voice_audio',
        targetModuleKey: 'variation.leadflow',
        filename: 'memo.webm',
        mimeType: 'audio/webm',
        contentBase64: Buffer.from('fake-audio-bytes').toString('base64'),
      }),
    });
    assert.equal(voiceRes.status, 201);
    const voiceBody = (await voiceRes.json()) as { reviewItem: { id: number; modelUsed: string } };
    assert.equal(voiceBody.reviewItem.modelUsed, 'gemini-3.5-transcribe+gemini-4-hydrogen');

    // 3. List pending reviews
    const listRes = await fetch(`${baseUrl}/api/v1/tenants/ai/reviews?status=pending_review`, { headers: hdrs });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { reviewItems: { id: number }[] };
    assert.equal(listBody.reviewItems.length, 2);

    // 4. Approve OCR review item with human-edited title -> transactionally creates LeadFlow record
    const approveRes = await fetch(`${baseUrl}/api/v1/tenants/ai/reviews/${ocrBody.reviewItem.id}/approve`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ title: 'Lakeside Solar Retrofit (Verified)', status: 'new' }),
    });
    assert.equal(approveRes.status, 200);
    const approveBody = (await approveRes.json()) as {
      reviewItem: { status: string; approvedRecordId: number };
      record: { id: number; title: string; moduleKey: string };
    };
    assert.equal(approveBody.reviewItem.status, 'approved');
    assert.equal(approveBody.reviewItem.approvedRecordId, approveBody.record.id);
    assert.equal(approveBody.record.title, 'Lakeside Solar Retrofit (Verified)');

    // Re-approving same review returns 409 ALREADY_REVIEWED
    const dupApproveRes = await fetch(`${baseUrl}/api/v1/tenants/ai/reviews/${ocrBody.reviewItem.id}/approve`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({}),
    });
    assert.equal(dupApproveRes.status, 409);

    // 5. Reject voice review item -> marked rejected and creates NO lead record
    const rejectRes = await fetch(`${baseUrl}/api/v1/tenants/ai/reviews/${voiceBody.reviewItem.id}/reject`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ reviewNote: 'Duplicate inquiry' }),
    });
    assert.equal(rejectRes.status, 200);
    const rejectBody = (await rejectRes.json()) as { reviewItem: { status: string; reviewNote: string } };
    assert.equal(rejectBody.reviewItem.status, 'rejected');
    assert.equal(rejectBody.reviewItem.reviewNote, 'Duplicate inquiry');

    const recListRes = await fetch(`${baseUrl}/api/v1/tenants/records?moduleKey=variation.leadflow`, { headers: hdrs });
    const recListBody = (await recListRes.json()) as { records: { title: string }[] };
    assert.ok(recListBody.records.some((r) => r.title === 'Lakeside Solar Retrofit (Verified)'));
    assert.ok(!recListBody.records.some((r) => r.title === 'Oakridge HVAC Contract'));
  } finally {
    await close();
  }
});
