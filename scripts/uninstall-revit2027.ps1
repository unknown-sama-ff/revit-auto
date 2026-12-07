[CmdletBinding(SupportsShouldProcess)]
param([ValidateSet('2025','2026','2027')][string]$RevitYear='2027')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'revit2027-registration.ps1')
$root = Split-Path -Parent $PSScriptRoot
$target = Get-LocalRevitRegistration $RevitYear
if (-not $PSCmdlet.ShouldProcess($target, "Remove a matching per-user Revit $RevitYear add-in registration")) { return }
Assert-RevitClosed
if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { return }
$xml = New-Object System.Xml.XmlDocument
$xml.XmlResolver = $null
$settings = New-Object System.Xml.XmlReaderSettings
$settings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit
$settings.XmlResolver = $null
$reader = [System.Xml.XmlReader]::Create($target, $settings)
try { $xml.Load($reader) } finally { $reader.Dispose() }
$entries = @($xml.SelectNodes('/RevitAddIns/AddIn'))
if ($entries.Count -ne 1 -or $entries[0].AddInId -ne '6E95F8A9-7A3D-4B4A-9C4F-93F1D92F31C8' -or $entries[0].FullClassName -ne 'RevitAutoV27.App') {
    throw 'Registration is not a standalone RevitAutoV27 add-in; nothing was removed.'
}
. (Join-Path $root 'v27/deployment.ps1')
$expected = [IO.Path]::GetFullPath((Get-V27DefaultDll $root $RevitYear))
$configured = [string]$entries[0].Assembly
$ownBuilds = @($expected)
$hostFolder = if($RevitYear -eq '2027'){'host'}else{"host-revit$RevitYear"}
$ownBuilds += Join-Path $root "v27-hotload\bin\Release\$hostFolder\RevitAutoV27.dll"
if (-not [IO.Path]::IsPathRooted($configured) -or [IO.Path]::GetFullPath($configured) -notin $ownBuilds) {
    throw 'Registration belongs to a different build or checkout; nothing was removed.'
}
Remove-Item -LiteralPath $target
