-- 017_tighten_org_memberships_rls_forward.down.sql
-- Intentionally preserves the tightened org_memberships_tenant_select RLS policy
-- on rollback so rolling back 017 never re-introduces cross-user membership reads.
-- Full policy removal during complete schema teardown is handled by
-- 004_rls_and_audit_immutability.down.sql.
select 1;
