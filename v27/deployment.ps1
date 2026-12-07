# Shared deployment paths. Relative arguments are anchored to the repository, never the caller's cwd.
function Get-V27DefaultDll([string]$Root,[ValidateSet('2025','2026','2027')][string]$RevitYear='2027') {
  if($RevitYear -ne '2027'){
    return Resolve-V27PackagePath $Root "v27\bin\Release\net8.0-windows-revit$RevitYear\RevitAutoV27.dll"
  }
  [xml]$project=Get-Content -LiteralPath (Join-Path $Root 'v27\RevitAutoV27.csproj') -Raw
  $nodes=$project.SelectNodes('/Project/PropertyGroup[not(@Condition)]/OutputPath[not(@Condition)]')
  if($nodes.Count -ne 1 -or [string]::IsNullOrWhiteSpace($nodes[0].InnerText)){
    throw 'The native project must declare exactly one unconditional default OutputPath.'
  }
  $output=$nodes[0].InnerText.Trim()
  return Resolve-V27PackagePath $Root (Join-Path 'v27' (Join-Path $output 'RevitAutoV27.dll'))
}
function Resolve-V27PackagePath([string]$Root,[string]$Path) {
  if(-not [IO.Path]::IsPathRooted($Path)){$Path=Join-Path $Root $Path}
  $resolved=[IO.Path]::GetFullPath($Path)
  $prefix=[IO.Path]::GetFullPath($Root).TrimEnd('\','/')+[IO.Path]::DirectorySeparatorChar
  if(-not $resolved.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)){
    throw 'Plugin output must remain inside this package so runtime settings can be located.'
  }
  return $resolved
}
function Resolve-V27RevitDirectory([string]$Path,[ValidateSet('2025','2026','2027')][string]$RevitYear='2027') {
  $expectedMajor=[int]$RevitYear-2000
  if([string]::IsNullOrWhiteSpace($Path)){$Path=[Environment]::GetEnvironmentVariable("REVIT_${RevitYear}_INSTALL_DIR")}
  if([string]::IsNullOrWhiteSpace($Path)){$Path=Join-Path $env:ProgramFiles "Autodesk\Revit $RevitYear"}
  $directory=[IO.Path]::GetFullPath($Path)
  $pairedFileVersion=$null
  $pairedAssemblyVersion=$null
  foreach($name in @('RevitAPI.dll','RevitAPIUI.dll')){
    $file=Join-Path $directory $name
    if(-not(Test-Path -LiteralPath $file -PathType Leaf)){
      throw "Missing $name. Specify -RevitInstallDir or REVIT_${RevitYear}_INSTALL_DIR pointing to Revit $RevitYear."
    }
    try{
      $version=[Diagnostics.FileVersionInfo]::GetVersionInfo($file)
      if([string]::IsNullOrWhiteSpace($version.FileVersion) -or $version.FileMajorPart -ne $expectedMajor){
        throw "Unsupported $name version $($version.FileVersion). Expected Revit API major $expectedMajor."
      }
      $identity=[Reflection.AssemblyName]::GetAssemblyName($file)
      if($identity.Name -ne [IO.Path]::GetFileNameWithoutExtension($name) -or $null -eq $identity.Version -or $identity.Version.Major -ne $expectedMajor){
        throw "Unsupported $name assembly identity. Expected $([IO.Path]::GetFileNameWithoutExtension($name)) major $expectedMajor."
      }
    }catch{
      throw "Cannot validate $name for Revit ${RevitYear}: $($_.Exception.Message)"
    }
    $fileVersion=[version]::new($version.FileMajorPart,$version.FileMinorPart,$version.FileBuildPart,$version.FilePrivatePart)
    if($null -ne $pairedFileVersion -and ($fileVersion -ne $pairedFileVersion -or $identity.Version -ne $pairedAssemblyVersion)){
      throw 'RevitAPI.dll and RevitAPIUI.dll must have matching file and assembly versions from one Revit installation.'
    }
    $pairedFileVersion=$fileVersion
    $pairedAssemblyVersion=$identity.Version
  }
  # These characters cannot safely be transported as an MSBuild property value.
  if($directory.IndexOfAny([char[]]';,') -ge 0){throw 'Revit install directory cannot contain MSBuild property separators (; or ,).'}
  return $directory
}
function Assert-V27Dll([string]$Root,[string]$Path) {
  $dll=Resolve-V27PackagePath $Root $Path
  if(-not(Test-Path -LiteralPath $dll -PathType Leaf)){throw 'Build-v27.ps1 must succeed before installation.'}
  $identity=[Reflection.AssemblyName]::GetAssemblyName($dll)
  if($identity.Name -ne 'RevitAutoV27'){throw 'AssemblyPath must identify the compiled RevitAutoV27 assembly.'}
  $parent=[IO.DirectoryInfo]::new([IO.Path]::GetDirectoryName($dll))
  while($null -ne $parent){
    if(Test-Path -LiteralPath (Join-Path $parent.FullName 'mcp\package.json') -PathType Leaf){
      if(-not $parent.FullName.Equals([IO.Path]::GetFullPath($Root).TrimEnd('\','/'),[StringComparison]::OrdinalIgnoreCase)){
        throw 'The selected DLL belongs to a different nested package.'
      }
      return $dll
    }
    $parent=$parent.Parent
  }
  throw 'Cannot locate the package containing the selected DLL.'
}
function Get-V27Node {
  $node=(Get-Command node -ErrorAction Stop).Source
  $text=& $node --version
  if($LASTEXITCODE -ne 0 -or $text -notmatch '^v(\d+)\.(\d+)\.(\d+)') {throw 'Cannot determine the Node.js version.'}
  if([version]$text.TrimStart('v') -lt [version]'20.11.0'){throw 'Node.js 20.11 or later is required.'}
  return $node
}

function Read-V27BridgeSettings([string]$Path) {
  try {
    $json=Get-Content -LiteralPath $Path -Raw
    if(-not $json.TrimStart().StartsWith('{')){throw 'Expected one object.'}
    $settings=ConvertFrom-Json -InputObject $json
  } catch {
    throw 'Cannot read runtime/bridge.json as a valid JSON settings file.'
  }
  if ($settings -isnot [pscustomobject]) {
    throw 'runtime/bridge.json must contain a JSON object.'
  }
  $names=@($settings.PSObject.Properties.Name)
  if ($names -cnotcontains 'port' -or ($settings.port -isnot [int] -and $settings.port -isnot [long]) -or $settings.port -lt 1024 -or $settings.port -gt 65535) {
    throw 'runtime/bridge.json port must be an integer between 1024 and 65535.'
  }
  if ($names -cnotcontains 'token' -or $settings.token -isnot [string] -or $settings.token.Length -lt 40) {
    throw 'runtime/bridge.json token must be a string of at least 40 characters.'
  }
  if ($settings.PSObject.Properties['planLifetimeMinutes']) {
    if (($settings.planLifetimeMinutes -isnot [int] -and $settings.planLifetimeMinutes -isnot [long]) -or
        $settings.planLifetimeMinutes -lt 15 -or $settings.planLifetimeMinutes -gt 480) {
      throw 'runtime/bridge.json planLifetimeMinutes must be an integer between 15 and 480.'
    }
  }
  return $settings
}

function Assert-V27PrivateAccessRule($AccessControl,[string[]]$AllowedSids,[string]$Label,[switch]$IncludeInherited) {
  $descriptor=[Security.AccessControl.RawSecurityDescriptor]::new($AccessControl.GetSecurityDescriptorBinaryForm(),0)
  if($null -eq $descriptor.DiscretionaryAcl){
    throw "Missing private access rules on $Label. Review its Windows permissions before installing."
  }
  $rules=$AccessControl.GetAccessRules($true,$IncludeInherited.IsPresent,[Security.Principal.SecurityIdentifier])
  foreach ($rule in $rules) {
    if ($rule.IdentityReference.Value -notin $AllowedSids -or $rule.AccessControlType -ne 'Allow') {
      throw "Unexpected access rule on $Label. Review its Windows permissions before installing."
    }
  }
}

function Get-V27RegistrationPath([string]$ProfileRoot,[ValidateSet('2025','2026','2027')][string]$RevitYear='2027') {
  if([string]::IsNullOrWhiteSpace($ProfileRoot)){throw 'A Windows per-user profile is required.'}
  return Join-Path $ProfileRoot "Autodesk\Revit\Addins\$RevitYear\RevitAutoV27.addin"
}
