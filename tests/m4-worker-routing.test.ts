import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createApiApp } from '../src/app-server.ts';
import { setSupabaseAdminForTest } from '../src/lib/supabase-admin.ts';
import { runWorkerCycle } from '../src/worker.ts';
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
        setSupabaseAdminForTest(null);
        server.close(() => resolve());
      }),
  };
}

test('M4: Migration 015 worker routing schema & RPC rollback exist cleanly on disk', async () => {
  const m15Up = await fs.readFile(
    path.resolve(process.cwd(), 'supabase/migrations/015_m4_worker_routing.sql'),
    'utf8',
  );
  const m15Down = await fs.readFile(
    path.resolve(process.cwd(), 'supabase/migrations/015_m4_worker_routing.down.sql'),
    'utf8',
  );
  assert.match(m15Up, /execution_target text not null default 'any'/i);
  assert.match(m15Up, /target_device_id text/i);
  assert.match(m15Up, /required_capabilities jsonb/i);
  assert.match(m15Up, /worker_mode text not null default 'cloud'/i);
  assert.match(m15Up, /tx_claim_background_jobs/i);
  assert.match(m15Down, /drop column if exists execution_target/i);
  assert.match(m15Down, /drop column if exists worker_mode/i);
});

test('M4: Cloud, local device, and capability routing isolate execution cleanly without cross-stealing', async () => {
  const db = new InMemorySupabase();
  const owner = db.seedUserAndSignIn('m4-owner@forge.dev', 'Password1234!', 'M4 Owner');
  const { baseUrl, close } = await startTestServer(db);

  try {
    const orgRes = await fetch(`${baseUrl}/api/v1/organizations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'M4 Hybrid Routing Org', appProfile: 'core' }),
    });
    assert.equal(orgRes.status, 201);
    const orgId = Number(((await orgRes.json()) as { organization: { id: number } }).organization.id);
    const hdrs = {
      Authorization: `Bearer ${owner.token}`,
      'X-Organization-Id': String(orgId),
      'Content-Type': 'application/json',
    };

    // Enqueue 4 jobs: cloud, local for dev-mac, local for dev-other, local requiring 'gpu_render'
    const enqueue = async (body: Record<string, unknown>) => {
      const r = await fetch(`${baseUrl}/api/v1/tenants/jobs`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 201);
      return (await r.json()) as {
        job: {
          id: string;
          status: string;
          executionTarget: string;
          targetDeviceId: string | null;
          requiredCapabilities: string[];
        };
      };
    };

    const cloudJob = await enqueue({
      jobType: 'audit.digest',
      executionTarget: 'cloud',
      runImmediately: false,
      payload: { label: 'cloud-only' },
    });
    assert.equal(cloudJob.job.status, 'queued');
    assert.equal(cloudJob.job.executionTarget, 'cloud');

    // Local job queued via API stays 'queued' even when runImmediately is omitted
    const macLocalJob = await enqueue({
      jobType: 'audit.digest',
      executionTarget: 'local',
      targetDeviceId: 'dev-studio-mac',
      requiredCapabilities: ['local_fs'],
    });
    assert.equal(macLocalJob.job.status, 'queued');
    assert.equal(macLocalJob.job.executionTarget, 'local');
    assert.equal(macLocalJob.job.targetDeviceId, 'dev-studio-mac');
    assert.deepEqual(macLocalJob.job.requiredCapabilities, ['local_fs']);

    const otherLocalJob = await enqueue({
      jobType: 'audit.digest',
      executionTarget: 'local',
      targetDeviceId: 'dev-other-pc',
    });
    assert.equal(otherLocalJob.job.status, 'queued');

    const gpuLocalJob = await enqueue({
      jobType: 'audit.digest',
      executionTarget: 'local',
      requiredCapabilities: ['gpu_render'],
    });
    assert.equal(gpuLocalJob.job.status, 'queued');

    // 1. Run cloud worker cycle -> claims ONLY cloudJob (leaves all 3 local jobs queued)
    const cloudCycle = await runWorkerCycle({
      workerId: 'cloud-runner-1',
      workerMode: 'cloud',
      deviceId: null,
      capabilities: ['outbox', 'jobs'],
    });
    assert.equal(cloudCycle.jobs.completed, 1);

    const afterCloud = db.tables.background_jobs;
    assert.equal(afterCloud.find((j) => j.id === cloudJob.job.id)?.status, 'completed');
    assert.equal(afterCloud.find((j) => j.id === cloudJob.job.id)?.lease_owner, 'cloud-runner-1');
    assert.equal(afterCloud.find((j) => j.id === macLocalJob.job.id)?.status, 'queued');
    assert.equal(afterCloud.find((j) => j.id === otherLocalJob.job.id)?.status, 'queued');
    assert.equal(afterCloud.find((j) => j.id === gpuLocalJob.job.id)?.status, 'queued');

    // 2. Run local Mac worker with ['jobs', 'local_fs'] -> claims ONLY macLocalJob
    const macCycle = await runWorkerCycle({
      workerId: 'local-mac-1',
      workerMode: 'local',
      deviceId: 'dev-studio-mac',
      capabilities: ['jobs', 'local_fs'],
    });
    assert.equal(macCycle.jobs.completed, 1);
    assert.equal(afterCloud.find((j) => j.id === macLocalJob.job.id)?.status, 'completed');
    assert.equal(afterCloud.find((j) => j.id === macLocalJob.job.id)?.lease_owner, 'local-mac-1');
    assert.equal(afterCloud.find((j) => j.id === otherLocalJob.job.id)?.status, 'queued');
    assert.equal(afterCloud.find((j) => j.id === gpuLocalJob.job.id)?.status, 'queued');

    // 3. Check GET /tenants/jobs?executionTarget=local and GET /tenants/workers?workerMode=local
    const localJobsRes = await fetch(`${baseUrl}/api/v1/tenants/jobs?executionTarget=local`, {
      headers: hdrs,
    });
    assert.equal(localJobsRes.status, 200);
    const localJobsBody = (await localJobsRes.json()) as { jobs: { executionTarget: string }[] };
    assert.equal(localJobsBody.jobs.length, 3);
    assert.ok(localJobsBody.jobs.every((j) => j.executionTarget === 'local'));

    const localWorkersRes = await fetch(`${baseUrl}/api/v1/tenants/workers?workerMode=local`, {
      headers: hdrs,
    });
    assert.equal(localWorkersRes.status, 200);
    const localWorkersBody = (await localWorkersRes.json()) as {
      workers: { totalRegistered: number; nodes: { workerId: string; workerMode: string; deviceId: string | null }[] };
    };
    assert.equal(localWorkersBody.workers.totalRegistered, 1);
    assert.equal(localWorkersBody.workers.nodes[0].workerId, 'local-mac-1');
    assert.equal(localWorkersBody.workers.nodes[0].workerMode, 'local');
    assert.equal(localWorkersBody.workers.nodes[0].deviceId, 'dev-studio-mac');
  } finally {
    await close();
  }
});
