param(
    [string]$InstallDirectory = (Join-Path $env:LOCALAPPDATA 'Programs\jlink-mcp'),
    [switch]$SkipCodexRegistration
)
$ErrorActionPreference = 'Stop'
$InstallDirectory = [IO.Path]::GetFullPath($InstallDirectory)

foreach ($required in @('runtime\node.exe', 'app\standalone.js', 'app\package.json', 'LICENSE')) {
    if (-not (Test-Path (Join-Path $PSScriptRoot $required) -PathType Leaf)) {
        throw "Package file missing: $required. Extract the entire ZIP before installing."
    }
}
New-Item -ItemType Directory -Path $InstallDirectory -Force | Out-Null
if ($InstallDirectory.TrimEnd('\') -ne $PSScriptRoot.TrimEnd('\')) {
    foreach ($item in @('runtime', 'app', 'run.cmd', 'LICENSE', 'README-Windows.md')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $item) -Destination $InstallDirectory -Recurse -Force
    }
}

$node = Join-Path $InstallDirectory 'runtime\node.exe'
$server = Join-Path $InstallDirectory 'app\standalone.js'
$nodeToml = ConvertTo-Json -InputObject $node.Replace('\', '/') -Compress
$serverToml = ConvertTo-Json -InputObject $server.Replace('\', '/') -Compress
$config = "[mcp_servers.jlink-mcp]`r`ncommand = $nodeToml`r`nargs = [$serverToml]`r`n"
$configPath = Join-Path $InstallDirectory 'codex-mcp.toml'
[IO.File]::WriteAllText($configPath, $config, (New-Object Text.UTF8Encoding($false)))
Write-Host "Installed at: $InstallDirectory"
Write-Host "Manual Codex configuration: $configPath"

if (-not $SkipCodexRegistration) {
    $codex = Get-Command codex.cmd, codex.exe, codex -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($codex) {
        & $codex.Source mcp add jlink-mcp -- $node $server
        if ($LASTEXITCODE -ne 0) {
            throw "Files installed, but Codex registration failed. Use the configuration in $configPath."
        }
        Write-Host 'Registered jlink-mcp with Codex. Open a new chat to load it.'
    } else {
        Write-Host 'Codex CLI was not found. Add the generated TOML entry to your Codex MCP settings.'
    }
}
