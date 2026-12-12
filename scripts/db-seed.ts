import 'dotenv/config';
import { Pool } from 'pg';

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

    // Seed core + LeadFlow + HRFlow permissions
    const permissions = [
      ['orgs.manage', 'core', 'Manage organization settings and API keys'],
      ['members.manage', 'core', 'Invite, suspend, and revoke organization members'],
      ['roles.manage', 'core', 'Create and assign roles and permissions'],
      ['records.read', 'core', 'Read tenant records'],
      ['records.write', 'core', 'Create, update, and delete tenant records'],
      ['audit.read', 'core', 'Read and export organization audit logs'],
      ['jobs.dispatch', 'core', 'Dispatch outbox events and background jobs'],
      ['notifications.send', 'core', 'Send tenant notifications'],
      ['integrations.manage', 'core', 'Configure external integration adapters'],
      ['leads.create', 'leadflow', 'Create HVAC/plumbing leads'],
      ['leads.assign', 'leadflow', 'Assign leads to estimators'],
      ['employees.read', 'hrflow', 'View employee records'],
      ['leave.approve', 'hrflow', 'Approve leave requests'],
    ];

    for (const [key, scope, description] of permissions) {
      await client.query(
        `insert into public.permissions (key, scope, description)
         values ($1, $2, $3)
         on conflict (key) do update set scope = excluded.scope, description = excluded.description`,
        [key, scope, description],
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
      `Seeded ${permissions.length} permissions and organizations: LeadFlow=${orgA.rows[0].id}, HRFlow=${orgB.rows[0].id}`,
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
