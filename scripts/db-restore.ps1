param(
  [Parameter(Mandatory=$true)]
  [string]$BackupFile,
  [string]$DatabaseUrl = $env:DATABASE_URL
)

if (-not $DatabaseUrl) {
  Write-Error "DATABASE_URL is required."
  exit 1
}
if (-not (Test-Path $BackupFile)) {
  Write-Error "Backup file not found: $BackupFile"
  exit 1
}

Write-Host "Restoring PostgreSQL backup from $BackupFile..."
pg_restore --clean --if-exists --no-owner --no-acl --dbname="$DatabaseUrl" "$BackupFile"
if ($LASTEXITCODE -ne 0) {
  Write-Error "pg_restore failed with exit code $LASTEXITCODE"
  exit $LASTEXITCODE
}
Write-Host "Restore completed successfully."
