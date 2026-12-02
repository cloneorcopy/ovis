$ErrorActionPreference = 'Stop'
$installer = Join-Path $PSScriptRoot '..\install.ps1'
$scratch = Join-Path ([IO.Path]::GetTempPath()) "ovis-install-handoff-$PID"
$variables = 'OS', 'PROCESSOR_ARCHITECTURE', 'CI', 'PATH', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_CONFIG_HOME',
    'XDG_STATE_HOME', 'OVIS_REF', 'HERDR_WEB_UI_REF', 'OVIS_RUNTIME', 'OVIS_HC_BIN', 'OVIS_ADD', 'OVIS_ADD_ACCOUNT',
    'OVIS_JOIN', 'OVIS_INVITE', 'OVIS_FROM_SOURCE', 'OVIS_RELEASES_URL', 'OVIS_STATE_DIR', 'OVIS_UPDATE_CHANNEL',
    'HERDR_WEB_STATE_DIR', 'HERDR_PLUGIN_CONFIG_DIR', 'HERDR_PLUGIN_STATE_DIR'
$saved = @{}
foreach ($name in $variables) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }

function herdr {
    $global:LASTEXITCODE = 0
    switch ($args -join ' ') {
        '--version' { 'herdr 0.9.3' }
        'plugin list --json' {
            @{ result = @{ plugins = @(if ($state.plugin) { @{ plugin_id = 'devswha.ovis'; plugin_root = $state.plugin } }) } } |
                ConvertTo-Json -Depth 4 -Compress
        }
        'plugin config-dir devswha.ovis' { $config }
        'plugin uninstall devswha.ovis' { $state.plugin = $null }
        'status server --json' { '{"running":true}' }
        'plugin action invoke devswha.ovis.start-windows' {
            if (-not $state.old -and -not $state.foreign) {
                $state.new = $true
                New-Item -ItemType Directory -Force -Path $pluginState | Out-Null
                Set-Content -LiteralPath (Join-Path $pluginState 'server.pid') -Value '4202'
            }
        }
        'plugin install devswha/ovis --ref beta/v0.5.14-beta.8 --yes' { $state.plugin = $sourceRoot }
        default { throw "Unexpected herdr command: $args" }
    }
}
function bun {
    $global:LASTEXITCODE = 0
    if ($args[0] -eq '--version') { return '1.4.4' }
    if ($args[-1] -ne 'status') { throw "Unexpected Bun command: $args" }
    if ($state.old) { 'running http://127.0.0.1:7317 (pid 4101)' }
    elseif ($state.new) { 'running http://127.0.0.1:7317 (pid 4202)' }
    elseif ($state.foreign) { 'running http://127.0.0.1:7317' }
}
function Invoke-OldOvis {
    if (($args -join ' ') -ne 'plugin stop') { throw "Unexpected compiled Ovis command: $args" }
    $global:LASTEXITCODE = 0
    if ($state.refuseStop) { $global:LASTEXITCODE = 1 }
    elseif ($env:HERDR_PLUGIN_STATE_DIR -eq $oldState) { $state.old = $false }
}
function git {
    $global:LASTEXITCODE = 0
    if ($args[0] -eq 'ls-remote') { throw 'The plain installer tried to select a stable release over the beta plugin' }
    throw "Unexpected git command: $args"
}
function Invoke-WebRequest {
    if ("$($args[-1])" -like 'https://raw.githubusercontent.com/devswha/ovis/*/herdr-plugin.toml') {
        return @{ Content = 'id = "devswha.ovis"' }
    }
    throw "Unexpected download: $args"
}
function Get-ItemProperty { param($Path, $Name) if ($Name -eq 'Ovis on herdr-core' -and $state.signIn) { [pscustomobject]@{ $Name = $state.signIn } } }
function Remove-ItemProperty { param($Path, $Name) if ($Name -eq 'Ovis on herdr-core') { $state.signIn = $null } }
function Start-Sleep { param($Seconds) }

try {
    foreach ($name in $variables) { [Environment]::SetEnvironmentVariable($name, $null) }
    $env:OS = 'Windows_NT'; $env:PROCESSOR_ARCHITECTURE = 'AMD64'; $env:CI = '1'
    $env:PATH = $scratch
    $env:USERPROFILE = Join-Path $scratch 'profile'
    $env:LOCALAPPDATA = Join-Path $scratch 'local'
    $env:XDG_STATE_HOME = Join-Path $scratch 'state'
    $pluginState = Join-Path $env:XDG_STATE_HOME 'herdr\plugins\devswha.ovis'
    $homeDir = Join-Path $env:LOCALAPPDATA 'ovis'
    $config = Join-Path $scratch 'plugin config'
    $sourceRoot = Join-Path $scratch 'source plugin'
    $compiledRoot = Join-Path $homeDir 'plugin'
    $exe = Join-Path $homeDir 'bin\ovis-server.exe'
    $marker = Join-Path $homeDir 'runtime'
    $appState = Join-Path $env:USERPROFILE '.config\ovis'
    New-Item -ItemType Directory -Force -Path $compiledRoot, (Split-Path $exe), $config, (Join-Path $sourceRoot 'scripts'), $appState | Out-Null
    Set-Content -LiteralPath (Join-Path $sourceRoot 'scripts\plugin.ps1') -Value ''
    Set-Content -LiteralPath $exe -Value ''
    Set-Alias -Name $exe -Value Invoke-OldOvis
    $hc = Join-Path $scratch 'hc.exe'
    if ([Environment]::OSVersion.Platform -eq 'Win32NT') {
        Add-Type -OutputType ConsoleApplication -OutputAssembly $hc -TypeDefinition @'
public static class HandoffTestCore {
    public static void Main() { System.Console.WriteLine("hc 0.1.21"); }
}
'@
    } else {
        Set-Content -LiteralPath $hc -Value "#!/bin/sh`nprintf 'hc 0.1.21\n'"
        & /bin/chmod +x $hc
    }
    $env:OVIS_HC_BIN = $hc

    $releaseManifest = Join-Path (Split-Path $exe) 'ovis-server.json'
    $releases = Join-Path $scratch 'releases'
    New-Item -ItemType Directory -Path (Join-Path $releases 'v0.5.13') -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $releases 'v0.5.13\ovis-server.json') -Value '{"schema":1,"version":"0.5.13"}'
    $betaBuild = Join-Path $sourceRoot 'dist\build.json'
    New-Item -ItemType Directory -Path (Split-Path $betaBuild) | Out-Null
    $failures = @(foreach ($case in 'compiled plugin', 'standalone core', 'foreign listener', 'refused stop', 'beta channel', 'beta build', 'newer compiled release') {
        Remove-Item -LiteralPath $marker, $releaseManifest, $betaBuild, (Join-Path $appState 'update-channel'),
            (Join-Path $config 'env'), (Join-Path $pluginState 'server.pid') -Force -ErrorAction SilentlyContinue
        $state = @{ old = $true; new = $false; foreign = $case -eq 'foreign listener'; refuseStop = $case -eq 'refused stop'; plugin = $compiledRoot }
        $oldState = $pluginState
        $env:OVIS_RUNTIME = 'herdr'
        $env:OVIS_REF = 'beta/v0.5.14-beta.8'
        $env:OVIS_RELEASES_URL = $null
        if ($case -eq 'standalone core') {
            $state.plugin = $null
            $state.signIn = '"C:\Windows\powershell.exe" -File "C:\test\ovis\start-ovis.ps1"'
            $oldState = Join-Path $env:USERPROFILE '.local\state\ovis'
            Set-Content -LiteralPath $marker -Value 'herdr-core'
        }
        if ($case -in 'beta channel', 'beta build') {
            $state.plugin = $sourceRoot
            $env:OVIS_RUNTIME = $env:OVIS_REF = $null
            Set-Content -LiteralPath (Join-Path $config 'env') -Value 'OVIS_RUNTIME=herdr-core'
            if ($case -eq 'beta channel') { Set-Content -LiteralPath (Join-Path $appState 'update-channel') -Value 'beta' }
            else { Set-Content -LiteralPath $betaBuild -Value '{"version":"0.5.14-beta.8"}' }
        }
        if ($case -eq 'newer compiled release') {
            $env:OVIS_REF = $null
            $env:OVIS_RELEASES_URL = ([UriBuilder]@{ Scheme = 'file'; Host = ''; Path = $releases }).Uri.AbsoluteUri
            Set-Content -LiteralPath $releaseManifest -Value '{"version":"0.5.14"}'
        }
        $errorText = ''
        $said = try { & $installer 6>&1 | Out-String } catch { $errorText = $_.Exception.Message; '' }
        $ok = switch ($case) {
            { $_ -in 'beta channel', 'beta build' } { -not $errorText -and $state.old -and $state.plugin -eq $sourceRoot -and -not (Test-Path $marker) }
            'newer compiled release' { -not $errorText -and $state.old -and $state.plugin -eq $compiledRoot }
            'foreign listener' { $errorText -match 'did not start' -and -not $state.old -and -not $state.new }
            'refused stop' { $errorText -and $state.old -and $state.plugin -eq $compiledRoot -and -not $state.new }
            default { -not $errorText -and -not $state.old -and $state.new -and $said -match '\(pid 4202\)' -and -not $state.signIn -and -not (Test-Path $marker) }
        }
        if ($ok) { Write-Host "PASS Windows installer handoff: $case" }
        else { "${case}: old server=$($state.old), new server=$($state.new); $errorText $said" }
    })
    if ($failures.Count) { throw ($failures -join "`n") }
} finally {
    foreach ($name in $variables) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
