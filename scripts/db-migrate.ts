import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'supabase/migrations');

async function ensureMigrationsTable(pool: Pool) {
  await pool.query(`
    create table if not exists public.schema_migrations (
      version text primary key,
      applied_at timestamptz not null default now()
    );
  `);
}

async function runUp(pool: Pool) {
  await ensureMigrationsTable(pool);
  const files = (await fs.readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'))
    .sort();

  const appliedRes = await pool.query<{ version: string }>('select version from public.schema_migrations');
  const applied = new Set(appliedRes.rows.map((r) => r.version));

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`[skip] ${file} already applied`);
      continue;
    }
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(sql);
      await client.query('insert into public.schema_migrations(version) values ($1)', [file]);
      await client.query('commit');
      console.log(`[up] applied ${file}`);
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
  }
}

async function runDown(pool: Pool) {
  await ensureMigrationsTable(pool);
  const res = await pool.query<{ version: string }>(
    'select version from public.schema_migrations order by applied_at desc, version desc limit 1',
  );
  const latest = res.rows[0]?.version;
  if (!latest) {
    console.log('[down] no applied migrations to roll back');
    return;
  }
  const downFile = latest.replace(/\.sql$/, '.down.sql');
  const downPath = path.join(MIGRATIONS_DIR, downFile);
  const sql = await fs.readFile(downPath, 'utf8');
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(sql);
    await client.query('delete from public.schema_migrations where version = $1', [latest]);
    await client.query('commit');
    console.log(`[down] rolled back ${latest}`);
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

async function main() {
  const direction = process.argv[2] ?? 'up';
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required to run database migrations.');
    process.exit(1);
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    if (direction === 'up') await runUp(pool);
    else if (direction === 'down') await runDown(pool);
    else throw new Error(`Unknown migration direction "${direction}". Use "up" or "down".`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
