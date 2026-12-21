param(
  [string]$DatabaseUrl = $env:DATABASE_URL,
  [string]$OutputDir = ".\backups"
)

if (-not $DatabaseUrl) {
  Write-Error "DATABASE_URL is required."
  exit 1
}

if (-not (Test-Path $OutputDir)) {
  New-Item -ItemType Directory -Path $OutputDir | Out-Null
}

$timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$outFile = Join-Path $OutputDir "forgecore_$timestamp.dump"

$psqlCmd = Get-Command psql -ErrorAction SilentlyContinue
if ($psqlCmd) {
  $serverMajorRaw = & psql "$DatabaseUrl" -v ON_ERROR_STOP=1 -tAc "SELECT (current_setting('server_version_num')::int / 10000);"
  if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to inspect target PostgreSQL server version (exit code $LASTEXITCODE)"
    exit $LASTEXITCODE
  }
  $clientVerRaw = (& pg_dump --version | Out-String).Trim()
  $serverMajor = 0
  $clientMajor = 0
  [void][int]::TryParse(($serverMajorRaw | Out-String).Trim(), [ref]$serverMajor)
  if ($clientVerRaw -match '\(PostgreSQL\)\s+(\d+)') {
    $clientMajor = [int]$Matches[1]
  }
  if ($serverMajor -gt 0 -and $clientMajor -gt $serverMajor) {
    Write-Error "pg_dump major version ($clientMajor) is newer than PostgreSQL server major version ($serverMajor); install PostgreSQL $serverMajor client tools."
    exit 1
  }
}

Write-Host "Creating PostgreSQL custom-format backup at $outFile..."
pg_dump --format=custom --no-owner --no-acl --file="$outFile" "$DatabaseUrl"
if ($LASTEXITCODE -ne 0) {
  Write-Error "pg_dump failed with exit code $LASTEXITCODE"
  exit $LASTEXITCODE
}
Write-Host "Backup completed: $outFile"
