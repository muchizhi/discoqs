$ErrorActionPreference = 'Stop'
$adminSecure = Read-Host 'Admin password (hidden input)' -AsSecureString
function Convert-SecureToPlain($value) {
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($value)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
}
$env:ADMIN_PASSWORD = Convert-SecureToPlain $adminSecure
Write-Host 'Local shop: http://localhost:8765/'
Write-Host 'Discogs data stays local; run refresh-data.ps1 manually when requested.'
Write-Host 'Press Ctrl+C to stop the server.'
node .\server.mjs
