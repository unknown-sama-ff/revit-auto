param(
    [string]$RevitInstallDir,
    [ValidateSet('2025','2026','2027')][string]$RevitYear = '2027',
    [switch]$NoTrigger,
    [switch]$BuildHost
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
. (Join-Path $root 'v27\deployment.ps1')
$RevitInstallDir = Resolve-V27RevitDirectory $RevitInstallDir $RevitYear
$runtimeDir = Join-Path $root 'runtime'
$preference = Join-Path $runtimeDir 'hot-reload.enabled'
function Assert-HotReloadEnabled {
    if ((Test-Path -LiteralPath $preference) -and
        ((Get-Content -LiteralPath $preference -Raw).Trim() -cne 'true')) {
        throw 'Hot reload is disabled in the Revit-Auto panel. Use -NoTrigger to build without reloading.'
    }
}
if (-not $NoTrigger) { Assert-HotReloadEnabled }

$hotFolder = if ($RevitYear -eq '2027') { 'hot-dev' } else { "hot-dev-revit$RevitYear" }
$hotOut = Join-Path $root "v27\bin\Release\$hotFolder\"
$hotObj = Join-Path $root "v27\obj\Release\$hotFolder\"

Write-Host "[hot-dev] Building RevitAutoV27.dll (Revit $RevitYear) -> $hotOut"
dotnet build (Join-Path $root "v27\RevitAutoV27.csproj") -c Release "-p:RevitYear=$RevitYear" "-p:RevitInstallDir=$RevitInstallDir" "-p:OutputPath=$hotOut" "-p:IntermediateOutputPath=$hotObj"
if ($LASTEXITCODE -ne 0) {
    throw "Core build failed with exit code $LASTEXITCODE"
}

if ($BuildHost) {
    dotnet build (Join-Path $root "v27-hotload\RevitAutoV27.HotHost.csproj") -c Release "-p:RevitYear=$RevitYear" "-p:RevitInstallDir=$RevitInstallDir"
    if ($LASTEXITCODE -ne 0) { throw "Hot host build failed with exit code $LASTEXITCODE" }
    Write-Host "To opt into the hot host on the next manual Revit $RevitYear launch, run install-v27.ps1 -RevitYear $RevitYear -HotReload."
}
if (-not $NoTrigger) {
    Assert-HotReloadEnabled
    New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
    $triggerName = if ($RevitYear -eq '2027') { 'hot-reload.trigger' } else { "hot-reload-$RevitYear.trigger" }
    $trigger = Join-Path $runtimeDir $triggerName
    Set-Content -LiteralPath $trigger -Value ([DateTimeOffset]::UtcNow.ToString("O")) -Encoding UTF8
    Write-Host "[hot-dev] Triggered auto hot-reload via $trigger (the opt-in host reloads on a subsequent Revit Idling tick)."
}
