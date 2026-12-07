. (Join-Path (Split-Path -Parent $PSScriptRoot) 'v27/deployment.ps1')

function Get-LocalRevitRegistration([ValidateSet('2025','2026','2027')][string]$RevitYear='2027') {
    if (-not $env:APPDATA) { throw 'A Windows per-user profile is required.' }
    $target = Get-V27RegistrationPath $env:APPDATA $RevitYear
    for ($path = $target; $path; $path = Split-Path -Parent $path) {
        $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Registration paths with reparse points are not supported.'
        }
    }
    return $target
}

function Assert-RevitClosed {
    if (Get-Process -Name Revit -ErrorAction SilentlyContinue) {
        throw 'Close Revit manually before changing its registration.'
    }
}
