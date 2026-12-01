param(
    [string]$NodeVersion = '24.22.3',
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '..\release')
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$bundle = Join-Path $root 'out\mcp\standalone.js'
if (-not (Test-Path $bundle)) { throw 'Run npm run build first.' }
if ($NodeVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Use an exact Node.js version.' }
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$name = "jlink-mcp-$version-windows-x64"
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$work = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $work | Out-Null
try {
    $runtimeName = "node-v$NodeVersion-win-x64"
    $url = "https://nodejs.org/dist/v$NodeVersion"
    $runtimeZip = Join-Path $work "$runtimeName.zip"
    Invoke-WebRequest "$url/$runtimeName.zip" -OutFile $runtimeZip
    $sums = (Invoke-WebRequest "$url/SHASUMS256.txt").Content
    $entry = @($sums -split '\r?\n' | Where-Object { $_.EndsWith("  $runtimeName.zip") })
    if ($entry.Count -ne 1) { throw 'Runtime checksum entry missing or ambiguous.' }
    $expected = ($entry[0] -split '\s+')[0]
    if ((Get-FileHash $runtimeZip -Algorithm SHA256).Hash -ne $expected) { throw 'Node.js checksum mismatch.' }
    Expand-Archive -LiteralPath $runtimeZip -DestinationPath (Join-Path $work 'node')

    $stage = Join-Path $work $name
    New-Item -ItemType Directory -Path (Join-Path $stage 'runtime'), (Join-Path $stage 'app') | Out-Null
    Copy-Item (Join-Path $work "node\$runtimeName\node.exe") (Join-Path $stage 'runtime\node.exe')
    Copy-Item (Join-Path $work "node\$runtimeName\LICENSE") (Join-Path $stage 'runtime\LICENSE')
    Copy-Item $bundle (Join-Path $stage 'app\standalone.js')
    New-Item -ItemType Directory -Path (Join-Path $stage 'app\scripts') | Out-Null
    Copy-Item (Join-Path $root 'scripts\jlink-native-unlock.py') (Join-Path $stage 'app\scripts')
    $metadata = @{ name = 'jlink-mcp'; version = $version; private = $true } | ConvertTo-Json
    [IO.File]::WriteAllText((Join-Path $stage 'app\package.json'), $metadata, (New-Object Text.UTF8Encoding($false)))
    Copy-Item (Join-Path $root 'LICENSE') $stage
    Copy-Item (Join-Path $root 'packaging\windows\*') $stage
    [IO.File]::WriteAllText((Join-Path $stage 'runtime\VERSION'), "$NodeVersion`n")

    $archive = Join-Path $OutputDirectory "$name.zip"
    if (Test-Path $archive) { throw "Output already exists: $archive" }
    Compress-Archive -LiteralPath $stage -DestinationPath $archive
    $hash = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText((Join-Path $OutputDirectory 'SHA256SUMS'), "$hash  $name.zip`n")
    Write-Host "Created: $archive"
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
