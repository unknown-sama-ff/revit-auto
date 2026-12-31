[CmdletBinding(SupportsShouldProcess)]
param([string]$RevitInstallDir,[ValidateSet('2025','2026','2027')][string]$RevitYear='2027',[switch]$HotReload)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'revit2027-registration.ps1')
$root = Split-Path -Parent $PSScriptRoot
Write-Host (Get-V27McpInstallNote)
$target = Get-LocalRevitRegistration $RevitYear
if (-not $PSCmdlet.ShouldProcess($target, "Restore MCP dependencies, build, test and install the per-user Revit $RevitYear add-in")) { return }
Assert-RevitClosed
if (Test-Path -LiteralPath $target) { throw 'A RevitAutoV27 registration already exists. Nothing was overwritten.' }
$npm = Get-Command npm.cmd -ErrorAction Stop
& $npm.Source --prefix (Join-Path $root 'mcp') ci --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw 'MCP dependency restore failed; installation was not attempted.' }
& (Join-Path $root 'build-v27.ps1') -RevitInstallDir $RevitInstallDir -RevitYear $RevitYear
if ($HotReload) {
    & (Join-Path $root 'dev-hot-reload.ps1') -RevitInstallDir $RevitInstallDir -RevitYear $RevitYear -BuildHost -NoTrigger
}
Assert-RevitClosed
$target = Get-LocalRevitRegistration $RevitYear
if (Test-Path -LiteralPath $target) { throw 'A RevitAutoV27 registration appeared during build. Nothing was overwritten.' }
$installArgs = @{ RevitYear = $RevitYear; ModelApprovalMode = 'ExactPlanChat' }
if ($HotReload) { $installArgs.HotReload = $true }
& (Join-Path $root 'install-v27.ps1') @installArgs
