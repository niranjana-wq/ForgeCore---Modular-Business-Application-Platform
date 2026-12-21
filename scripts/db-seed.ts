import 'dotenv/config';
import { Pool } from 'pg';
import { CORE_PERMISSIONS } from '../src/core/bootstrap.ts';

async function seed() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required to seed the database.');
    process.exit(1);
  }
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query('begin');

    // Seed core + LeadFlow + HRFlow + ArtCraft permissions from single source of truth
    for (const perm of CORE_PERMISSIONS) {
      await client.query(
        `insert into public.permissions (key, scope, description, organization_id)
         values ($1, $2, $3, null)
         on conflict (key) where organization_id is null do update set scope = excluded.scope, description = excluded.description`,
        [perm.key, perm.scope, perm.description],
      );
    }

    // Seed two isolated demo organizations for dev/test verification
    const orgA = await client.query<{ id: number }>(
      `insert into public.organizations (name, slug, app_profile)
       values ('Oakridge HVAC (LeadFlow)', 'oakridge-hvac', 'leadflow')
       on conflict (slug) do update set name = excluded.name
       returning id`,
    );
    const orgB = await client.query<{ id: number }>(
      `insert into public.organizations (name, slug, app_profile)
       values ('Meridian PeopleOps (HRFlow)', 'meridian-hr', 'hrflow')
       on conflict (slug) do update set name = excluded.name
       returning id`,
    );

    await client.query('commit');
    console.log(
      `Seeded ${CORE_PERMISSIONS.length} permissions and organizations: LeadFlow=${orgA.rows[0].id}, HRFlow=${orgB.rows[0].id}`,
    );
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
