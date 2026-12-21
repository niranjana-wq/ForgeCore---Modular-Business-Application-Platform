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
$restoreArgs = @("--no-owner", "--no-acl", "--exit-on-error")
$psqlCmd = Get-Command psql -ErrorAction SilentlyContinue
if ($psqlCmd) {
  $serverMajorRaw = & psql "$DatabaseUrl" -v ON_ERROR_STOP=1 -tAc "SELECT (current_setting('server_version_num')::int / 10000);"
  if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to inspect target PostgreSQL server version (exit code $LASTEXITCODE)"
    exit $LASTEXITCODE
  }
  $clientVerRaw = (& pg_restore --version | Out-String).Trim()
  $serverMajor = 0
  $clientMajor = 0
  [void][int]::TryParse(($serverMajorRaw | Out-String).Trim(), [ref]$serverMajor)
  if ($clientVerRaw -match '\(PostgreSQL\)\s+(\d+)') {
    $clientMajor = [int]$Matches[1]
  }
  if ($serverMajor -gt 0 -and $clientMajor -gt $serverMajor) {
    Write-Error "pg_restore major version ($clientMajor) is newer than PostgreSQL server major version ($serverMajor); install PostgreSQL $serverMajor client tools."
    exit 1
  }
  $objCountRaw = & psql "$DatabaseUrl" -v ON_ERROR_STOP=1 -tAc "SELECT ((SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'auth') AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')) + (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public', 'auth')));"
  if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to inspect target database before restore (exit code $LASTEXITCODE)"
    exit $LASTEXITCODE
  }
  $objCount = 0
  if ([int]::TryParse(($objCountRaw | Out-String).Trim(), [ref]$objCount) -and $objCount -gt 0) {
    $restoreArgs += @("--clean", "--if-exists")
  }
} else {
  $restoreArgs += @("--clean", "--if-exists")
}

& pg_restore @restoreArgs --dbname="$DatabaseUrl" "$BackupFile"
if ($LASTEXITCODE -ne 0) {
  Write-Error "pg_restore failed with exit code $LASTEXITCODE"
  exit $LASTEXITCODE
}
Write-Host "Restore completed successfully."
