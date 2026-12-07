param([int]$Limit = 0)
$ErrorActionPreference = 'Stop'

$tokenSecure = Read-Host 'Discogs API token (ввод скрыт)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($tokenSecure)
try { $env:DISCOGS_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }

try {
    if ($Limit -gt 0) { node .\refresh-data.mjs "--limit=$Limit" }
    else { node .\refresh-data.mjs }
    exit $LASTEXITCODE
}
finally { Remove-Item Env:\DISCOGS_TOKEN -ErrorAction SilentlyContinue }
