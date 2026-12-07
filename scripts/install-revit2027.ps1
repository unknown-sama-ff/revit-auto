[CmdletBinding(SupportsShouldProcess)]
param([string]$RevitInstallDir,[ValidateSet('2025','2026','2027')][string]$RevitYear='2027')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'revit2027-registration.ps1')
$root = Split-Path -Parent $PSScriptRoot
$target = Get-LocalRevitRegistration $RevitYear
if (-not $PSCmdlet.ShouldProcess($target, "Restore MCP dependencies, build, test and install the per-user Revit $RevitYear add-in")) { return }
Assert-RevitClosed
if (Test-Path -LiteralPath $target) { throw 'A RevitAutoV27 registration already exists. Nothing was overwritten.' }
$npm = Get-Command npm.cmd -ErrorAction Stop
& $npm.Source --prefix (Join-Path $root 'mcp') ci --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw 'MCP dependency restore failed; installation was not attempted.' }
& (Join-Path $root 'build-v27.ps1') -RevitInstallDir $RevitInstallDir -RevitYear $RevitYear
Assert-RevitClosed
$target = Get-LocalRevitRegistration $RevitYear
if (Test-Path -LiteralPath $target) { throw 'A RevitAutoV27 registration appeared during build. Nothing was overwritten.' }
& (Join-Path $root 'install-v27.ps1') -RevitYear $RevitYear -ModelApprovalMode ExactPlanChat
