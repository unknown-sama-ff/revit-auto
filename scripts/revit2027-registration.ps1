function Get-LocalRevitRegistration {
    if (-not $env:APPDATA) { throw 'A Windows per-user profile is required.' }
    $directory = Join-Path $env:APPDATA 'Autodesk\Revit\Addins\2027'
    $target = Join-Path $directory 'RevitAutoV27.addin'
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
