param(
    [string]$InstallDirectory = (Join-Path $env:LOCALAPPDATA 'Programs\jlink-mcp'),
    [switch]$SkipCodexRegistration,
    [string]$JLinkInstallDir = $env:JLINK_INSTALL_DIR
)
$ErrorActionPreference = 'Stop'
$InstallDirectory = [IO.Path]::GetFullPath($InstallDirectory)

function Test-JLinkInstallDir([string]$Directory) {
    return (Test-Path -LiteralPath (Join-Path $Directory 'JLink.exe') -PathType Leaf) -and
           (Test-Path -LiteralPath (Join-Path $Directory 'JLinkGDBServerCL.exe') -PathType Leaf)
}

foreach ($required in @('runtime\node.exe', 'app\standalone.js', 'app\package.json', 'LICENSE')) {
    if (-not (Test-Path (Join-Path $PSScriptRoot $required) -PathType Leaf)) {
        throw "Package file missing: $required. Extract the entire ZIP before installing."
    }
}

if ([string]::IsNullOrWhiteSpace($JLinkInstallDir)) {
    $roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432) |
        Where-Object { $_ } | Sort-Object -Unique
    $candidates = @(foreach ($root in $roots) {
        $segger = Join-Path $root 'SEGGER'
        if (Test-Path -LiteralPath $segger -PathType Container) {
            Get-ChildItem -LiteralPath $segger -Directory -Filter 'JLink*' |
                Select-Object -ExpandProperty FullName
        }
    })
    $candidates += @(Get-Command JLink.exe -CommandType Application -All -ErrorAction SilentlyContinue |
        ForEach-Object { Split-Path -Parent $_.Source })
    $candidates = @($candidates | Sort-Object -Unique | Where-Object { Test-JLinkInstallDir $_ })
    if ($candidates.Count -eq 0) {
        throw 'J-Link was not found. Install the SEGGER J-Link software or rerun with -JLinkInstallDir <directory>.'
    }
    if ($candidates.Count -gt 1) {
        throw ("Multiple J-Link installations found. Rerun with -JLinkInstallDir <directory>:" +
            [Environment]::NewLine + ($candidates -join [Environment]::NewLine))
    }
    $JLinkInstallDir = $candidates[0]
}
$JLinkInstallDir = [IO.Path]::GetFullPath($JLinkInstallDir)
if (-not (Test-JLinkInstallDir $JLinkInstallDir)) {
    throw "J-Link directory must contain JLink.exe and JLinkGDBServerCL.exe: $JLinkInstallDir"
}

New-Item -ItemType Directory -Path $InstallDirectory -Force | Out-Null
if ($InstallDirectory.TrimEnd('\') -ne $PSScriptRoot.TrimEnd('\')) {
    foreach ($item in @('runtime', 'app', 'run.cmd', 'LICENSE', 'README-Windows.md')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $item) -Destination $InstallDirectory -Recurse -Force
    }
}

$node = Join-Path $InstallDirectory 'runtime\node.exe'
$launcher = Join-Path $InstallDirectory 'start.cjs'
$jlinkJs = ConvertTo-Json -InputObject $JLinkInstallDir -Compress
$encoding = New-Object Text.UTF8Encoding($false)
[IO.File]::WriteAllText($launcher, "process.env.JLINK_INSTALL_DIR = $jlinkJs;`r`nrequire('./app/standalone.js');`r`n", $encoding)

$nodeToml = ConvertTo-Json -InputObject $node.Replace('\', '/') -Compress
$launcherToml = ConvertTo-Json -InputObject $launcher.Replace('\', '/') -Compress
$config = "[mcp_servers.jlink-mcp]`r`ncommand = $nodeToml`r`nargs = [$launcherToml]`r`n"
$configPath = Join-Path $InstallDirectory 'codex-mcp.toml'
[IO.File]::WriteAllText($configPath, $config, $encoding)
Write-Host "Installed at: $InstallDirectory"
Write-Host "J-Link directory: $JLinkInstallDir"
Write-Host "Manual Codex configuration: $configPath"

if (-not $SkipCodexRegistration) {
    $codex = Get-Command codex.cmd, codex.exe, codex -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($codex) {
        & $codex.Source mcp add jlink-mcp -- $node $launcher
        if ($LASTEXITCODE -ne 0) {
            throw "Files installed, but Codex registration failed. Use the configuration in $configPath."
        }
        Write-Host 'Registered jlink-mcp with Codex. Open a new chat to load it.'
    } else {
        Write-Host 'Codex CLI was not found. Add the generated TOML entry to your Codex MCP settings.'
    }
}
