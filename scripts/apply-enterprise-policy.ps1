[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)]
    [string]$PolicyPath,
    [string]$TargetPath = (Join-Path (Split-Path $PSScriptRoot -Parent) "runtime\enterprise-policy.json"),
    [switch]$Yes
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $PolicyPath -PathType Leaf)) {
    throw "Enterprise policy file not found: $PolicyPath"
}

$raw = Get-Content -LiteralPath $PolicyPath -Raw -Encoding UTF8
$parsed = $raw | ConvertFrom-Json

if ($parsed.schema -ne 'revit-auto.enterprise-policy/1') {
    throw "Unsupported policy schema '$($parsed.schema)'. Expected 'revit-auto.enterprise-policy/1'."
}
if ([string]::IsNullOrWhiteSpace($parsed.policyId) -or [string]::IsNullOrWhiteSpace($parsed.version)) {
    throw "Policy must define non-empty policyId and version."
}
if ($null -eq $parsed.settings) {
    throw "Policy must define a settings object."
}

$allowedKeys = @('permissionProfile', 'mcpPaused', 'forceReadOnlyOnWorkshared', 'requireUniqueIdOnDelete', 'toolProfile', 'allowedTools', 'deniedTools')
foreach ($prop in $parsed.settings.PSObject.Properties) {
    if ($allowedKeys -notcontains $prop.Name) {
        throw "Unsupported enterprise policy setting '$($prop.Name)'."
    }
}

$targetDir = Split-Path $TargetPath -Parent
if ($PSCmdlet.ShouldProcess($TargetPath, "Apply enterprise policy '$($parsed.policyId)' v$($parsed.version)")) {
    if (-not $Yes -and -not $WhatIfPreference) {
        Write-Host "Applying enterprise policy '$($parsed.policyId)' v$($parsed.version) -> $TargetPath"
    }
    if (-not (Test-Path -LiteralPath $targetDir)) {
        New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    }
    if (Test-Path -LiteralPath $TargetPath -PathType Leaf) {
        $backup = "$TargetPath.bak.$(Get-Date -Format 'yyyyMMdd-HHmmss')"
        Copy-Item -LiteralPath $TargetPath -Destination $backup -Force
    }
    $tmp = "$TargetPath.tmp.$PID"
    [System.IO.File]::WriteAllText($tmp, ($parsed | ConvertTo-Json -Depth 10), (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $TargetPath -Force
    Write-Output "Enterprise policy '$($parsed.policyId)' applied to $TargetPath"
}
