# Read-only. Never start a CAD process or look up an executable on PATH.
[CmdletBinding()]
param([switch]$Json)
$ErrorActionPreference = 'Stop'

function Test-CadLocalPath([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or $Path.Substring(2).Contains(':')) { return $false }
    try {
        $full = [IO.Path]::GetFullPath($Path)
        if ([IO.DriveInfo]::new($full.Substring(0,3)).DriveType -ne 'Fixed') { return $false }
        $dir = [IO.DirectoryInfo]::new($full)
        $chain = @()
        while ($dir) { $chain = @($dir.FullName) + $chain; $dir = $dir.Parent }
        foreach ($part in $chain) {
            if ([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint) { return $false }
        }
        return $true
    } catch { return $false }
}

function Get-CadInstallDirectories {
    # Machine registrations also cover localized or custom locations on other disks.
    $key = 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Autodesk\AutoCAD'
    foreach ($release in (Get-ChildItem -LiteralPath $key -ErrorAction SilentlyContinue | Select-Object -First 64)) {
        foreach ($product in (Get-ChildItem -LiteralPath $release.PSPath -ErrorAction SilentlyContinue | Select-Object -First 64)) {
            $record = Get-ItemProperty -LiteralPath $product.PSPath -ErrorAction SilentlyContinue
            if ($record.AcadLocation) { [Environment]::ExpandEnvironmentVariables($record.AcadLocation) }
        }
    }
    $app = Get-ItemProperty -LiteralPath 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\acad.exe' -ErrorAction SilentlyContinue
    if ($app.'(default)') { [IO.Path]::GetDirectoryName($app.'(default)'.Trim('"')) }
    # No recursive drive scan, network roots, or junctions.
    $roots = foreach ($disk in [IO.DriveInfo]::GetDrives()) {
        if ($disk.DriveType -ne 'Fixed' -or !$disk.IsReady) { continue }
        foreach ($sub in 'Autodesk','Program Files\Autodesk','CAD') { [IO.Path]::Combine($disk.Name,$sub) }
    }
    foreach ($root in $roots) {
        if (!(Test-CadLocalPath $root)) { continue }
        Get-ChildItem -LiteralPath $root -Directory -Filter 'AutoCAD 20*' -ErrorAction SilentlyContinue |
            Select-Object -First 64 -ExpandProperty FullName
    }
}

function Get-CadVerifiedConsole([string]$File) {
    if (!(Test-CadLocalPath $File) -or [IO.Path]::GetFileName($File) -ne 'accoreconsole.exe') { return }
    try {
        $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($File)
        if ($info.ProductName -notmatch 'AcCoreConsole|AutoCAD' -or $info.CompanyName -notmatch '^Autodesk\b') { return }
        $signature = Get-AuthenticodeSignature -LiteralPath $File
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|, )O="?Autodesk, Inc\."?(?:,|$)') { return }
        [pscustomobject]@{
            path = [IO.Path]::GetFullPath($File)
            version = [version]::new($info.FileMajorPart,$info.FileMinorPart,$info.FileBuildPart,$info.FilePrivatePart)
        }
    } catch { return }
}

function Find-CadConsole {
    $explicit = $env:REVIT_AI_DWG_CONSOLE_PATH
    $result = [ordered]@{status='not_found'; source='automatic'; path=$null; version=$null; verifiedCount=0}
    if ($explicit) {
        # Never silently substitute a different installation for an explicit choice.
        $result.source = 'environment'
        $result.status = 'explicit_unverified'
        $candidates = @($explicit)
    } else {
        $candidates = @(Get-CadInstallDirectories | Where-Object { $_ -match '^[A-Za-z]:[\\/]' } |
            ForEach-Object { [IO.Path]::Combine($_,'accoreconsole.exe') } | Sort-Object -Unique)
    }
    $verified = @($candidates | ForEach-Object { Get-CadVerifiedConsole $_ } | Sort-Object version -Descending)
    $result.verifiedCount = $verified.Count
    if ($verified.Count -gt 1 -and $verified[0].version -eq $verified[1].version) {
        $result.status = 'ambiguous'
    } elseif ($verified.Count) {
        $result.status = 'verified'
        $result.path = $verified[0].path
        $result.version = $verified[0].version.ToString()
    }
    [pscustomobject]$result
}

if ($MyInvocation.InvocationName -ne '.') {
    if ($Json) {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        Find-CadConsole | ConvertTo-Json -Compress
    } else { Find-CadConsole }
}
