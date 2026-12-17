export function isMissingMigrationTableError(
  err: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!err) return false;
  return (
    err.code === '42P01' ||
    err.code === 'PGRST205' ||
    err.code === 'PGRST204' ||
    err.code === '42703' ||
    /does not exist|schema cache/i.test(err.message ?? '')
  );
}
