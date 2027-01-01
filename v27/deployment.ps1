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
  if([string]::IsNullOrWhiteSpace($Path)){
    foreach($candidate in (Get-V27InstallCandidates $RevitYear | Select-Object -Unique)){
      if($candidate -notmatch '^[A-Za-z]:[\\/]' -or -not (Test-Path -LiteralPath (Join-Path $candidate 'RevitAPI.dll') -PathType Leaf -ErrorAction SilentlyContinue)){continue}
      try {return Resolve-V27RevitDirectory $candidate $RevitYear} catch {continue}
    }
    throw "No verified Revit $RevitYear API pair. Specify -RevitInstallDir or REVIT_$($RevitYear)_INSTALL_DIR."
  }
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
# Never import a plugin into the executing CLR. Inspect the actual PE references,
# not a folder name (an incorrectly copied DLL can have the right path and name).
function Assert-V27ApiReferences([string]$Dll,[ValidateSet('2025','2026','2027')][string]$Year) {
  $majors=@{}
  if($PSVersionTable.PSEdition -eq 'Desktop'){
    # Desktop's reflection-only context refuses two same-name DLLs. Isolate each
    # metadata read so hot host and core cannot alias or poison a later check.
    # Use text instead of the nested scriptblock CLIXML transport, which can stall
    # when stdin is owned by an agent. No DLL path is interpolated into code.
    $reader = {
      $ErrorActionPreference='Stop'
      $metadata=[Reflection.Assembly]::ReflectionOnlyLoad([IO.File]::ReadAllBytes($env:REVIT_AUTO_METADATA_FILE))
      foreach($reference in $metadata.GetReferencedAssemblies()){
        if($reference.Name -in @('RevitAPI','RevitAPIUI')){
          $reference.Name+'='+$reference.Version.Major
        }
      }
    }
    $oldFile=$env:REVIT_AUTO_METADATA_FILE
    try {
      $env:REVIT_AUTO_METADATA_FILE=$Dll
      $references=& (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -InputFormat Text -OutputFormat Text -Command $reader.ToString()
      if($LASTEXITCODE -ne 0){throw "Plugin metadata inspection failed ($LASTEXITCODE)."}
    } finally { $env:REVIT_AUTO_METADATA_FILE=$oldFile }
    foreach($reference in $references){
      if($reference -cmatch '^(RevitAPI|RevitAPIUI)=([0-9]+)$'){$majors[$Matches[1]]=[int]$Matches[2]}
    }
  }else{
    $stream=[IO.File]::OpenRead($Dll)
    $pe=$null
    try {
      $pe=[Reflection.PortableExecutable.PEReader]::new($stream)
      $reader=[Reflection.Metadata.PEReaderExtensions]::GetMetadataReader($pe)
      foreach($handle in $reader.AssemblyReferences){
        $reference=$reader.GetAssemblyReference($handle)
        $majors[$reader.GetString($reference.Name)]=$reference.Version.Major
      }
    }finally{
      if($null -ne $pe){$pe.Dispose()}
      $stream.Dispose()
    }
  }
  foreach($name in @('RevitAPI','RevitAPIUI')){
    if($majors[$name] -ne ([int]$Year-2000)){throw "Plugin must reference $name for Revit $Year."}
  }
}

function Assert-V27Dll([string]$Root,[string]$Path,[string]$RevitYear) {
  $dll=Resolve-V27PackagePath $Root $Path
  if(-not(Test-Path -LiteralPath $dll -PathType Leaf)){throw 'Build-v27.ps1 must succeed before installation.'}
  $identity=[Reflection.AssemblyName]::GetAssemblyName($dll)
  if($identity.Name -ne 'RevitAutoV27'){throw 'AssemblyPath must identify the compiled RevitAutoV27 assembly.'}
  if($RevitYear){Assert-V27ApiReferences $dll $RevitYear}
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

# Only known installation keys and bounded fixed-drive layouts; never search whole disks.
function Get-V27InstallCandidates([string]$Year) {
  foreach($key in @("Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Autodesk\Revit\Revit $Year","Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Autodesk\Revit\$Year")){
    $record=Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
    foreach($value in @($record.InstallationLocation,$record.InstallLocation,$record.InstallPath)){
      if($value){[Environment]::ExpandEnvironmentVariables($value)}
    }
  }
  foreach($base in @($env:ProgramW6432,$env:ProgramFiles)){
    if($base){Join-Path $base "Autodesk\Revit $Year"}
  }
  foreach($disk in [IO.DriveInfo]::GetDrives()){
    if($disk.DriveType -ne 'Fixed' -or !$disk.IsReady){continue}
    foreach($layout in @("Autodesk\Revit $Year","Program Files\Autodesk\Revit $Year","Revit $Year","Revit $Year\Autodesk\Revit $Year")){
      Join-Path $disk.Name $layout
    }
  }
}

# F3 registrations are private flat objects. Only a canonical PID, target ID
# and port escape this helper. No parser text, raw filenames or credentials.
function Read-V27InstanceEndpoint([IO.FileInfo]$File,[string]$Year) {
  try {
    if(($File.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $File.Length -gt 65536){return}
    $raw=[IO.File]::ReadAllText($File.FullName,[Text.UTF8Encoding]::new($false,$true))
    # Count scalar pairs before ConvertFrom-Json (which silently folds duplicate keys).
    $pair='"[a-zA-Z]+"\s*:\s*(?:"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4}))*"|[1-9][0-9]{0,9})'
    if($raw -cnotmatch ('\A\s*\{\s*(?:'+$pair+'\s*,\s*){7}'+$pair+'\s*\}\s*\z')){return}
    # Keep round-trip timestamp precision on hosts which coerce ISO strings to DateTime.
    $record=ConvertFrom-Json -InputObject ($raw -creplace '("(?:processStartUtc|startedUtc)"\s*:\s*")','$1utc:')
    $keys=@($record.PSObject.Properties.Name)
    foreach($key in @('schemaVersion','targetId','port','token','pid','processStartUtc','revitYear','startedUtc')){
      if($keys -cnotcontains $key){return}
    }
    foreach($key in @('schemaVersion','pid','port','revitYear')){
      if($record.$key -isnot [int] -and $record.$key -isnot [long]){return}
    }
    if($record.schemaVersion -ne 1 -or $record.revitYear -ne [int]$Year -or $record.pid -gt [int]::MaxValue -or
       $record.port -lt 1024 -or $record.port -gt 65535 -or $record.token -isnot [string] -or
       $record.token -cnotmatch '\A[!-~]{40,512}\z' -or $record.targetId -cne "revit-$Year-$($record.pid)" -or
       $File.Name -cne "bridge-$Year-$($record.pid).json"){return}
    # Accept the MCP router's UTC spellings, preserving all seven .NET ticks.
    $start=$null
    foreach($stamp in @($record.processStartUtc,$record.startedUtc)){
      if($stamp -cnotmatch '\Autc:([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,7}))?(?:Z|\+00:00)\z'){return}
      $canonical=$Matches[1]+'.'+([string]$Matches[2]).PadRight(7,'0')+'Z'
      $instant=[DateTime]::ParseExact($canonical,'O',[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind)
      if($instant.Ticks -le 621355968000000000 -or ($null -ne $start -and $instant -lt $start)){return}
      $start=$instant
    }
    [ordered]@{targetId=$record.targetId;pid=[int]$record.pid;port=[int]$record.port}
  }catch{return}
}

function Get-V27BridgeDiagnostics([string]$Root,[ValidateSet('2025','2026','2027')][string]$Year) {
  $rows=[Collections.Generic.List[object]]::new()
  $legacy=[ordered]@{configured=$false;loopbackTcp=$false}
  $summary=[ordered]@{source='none';registeredInstanceCount=0;listeningInstanceCount=0;invalidRegistrationCount=0;
    instances=$rows;legacy=$legacy;listenerSnapshotAvailable=$false;scanComplete=$false}
  try {
    # Passive snapshot only: no connection to a running Revit, no RPC, no authentication.
    $ports=@{}
    $loopback=[Net.IPAddress]::Loopback
    foreach($endpoint in [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()){
      if($endpoint.Address.Equals($loopback) -or $endpoint.Address.Equals([Net.IPAddress]::Any)){$ports[$endpoint.Port]=$true}
    }
    $summary.listenerSnapshotAvailable=$true
  }catch{$ports=@{}}
  try {
    $runtime=[IO.DirectoryInfo]::new((Join-Path $Root 'runtime'))
    for($dir=$runtime;$null -ne $dir;$dir=$dir.Parent){
      if(!$dir.Exists -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)){return $summary}
    }
    $config=Join-Path $runtime.FullName 'bridge.json'
    try {
      $file=Get-Item -LiteralPath $config -Force -ErrorAction Stop
      if(!$file.PSIsContainer -and !($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $file.Length -le 65536){
        $settings=Read-V27BridgeSettings $config
        $legacy.configured=$true
        $legacy.loopbackTcp=$ports.ContainsKey([int]$settings.port)
        $summary.source='legacy'
      }
    }catch{}
    # The F3 router uses legacy only when no instance files exist (any year).
    $registry=@($runtime.EnumerateFiles() | Where-Object {$_.Name -match '^bridge-.*\.json$'} | Select-Object -First 257)
    if($registry.Count){$summary.source='registry'}
    if($registry.Count -gt 256){return $summary}
    foreach($f in ($registry | Sort-Object Name)){
      if($f.Name -notlike "bridge-$Year-*.json"){continue}
      $entry=Read-V27InstanceEndpoint $f $Year
      if(!$entry){$summary.invalidRegistrationCount++;continue}
      $entry.loopbackTcp=$ports.ContainsKey($entry.port)
      $rows.Add($entry)
      $summary.registeredInstanceCount++
      if($entry.loopbackTcp){$summary.listeningInstanceCount++}
    }
    $summary.scanComplete=$true
  }catch{}
  return $summary
}

function Get-V27McpEntry([string]$Root,[bool]$HotReload) {
  $entry=if($HotReload){'mcp\revit-custom-hot.mjs'}else{'mcp\revit-custom.mjs'}
  return Resolve-V27PackagePath $Root $entry
}

function Get-V27McpInstallNote {
  'MCP defaults to facade (on-demand tools). No external skill library, gateway or CAD MCP is required. Only direct DWG preflight needs AutoCAD Core Console (accoreconsole.exe). Signed installations are detected automatically. Set REVIT_AI_DWG_CONSOLE_PATH, pass consolePath or reuse preflight JSON. Run scripts/revit-doctor.ps1 to check.'
}

function Get-V27EnvironmentReport([string]$Root,[ValidateSet('2025','2026','2027')][string]$Year,[string]$InstallDir,[bool]$RequireHot=$false,[string]$AssemblyPath=''){
  $ErrorActionPreference='Stop'
  $checks=[Collections.Generic.List[object]]::new()
  function Add-Check([string]$Code,[bool]$Ok,[string]$Fix){
    $checks.Add([ordered]@{code=$Code;ok=$Ok;remedy=$(if(!$Ok){$Fix}else{''})})
  }
  $api=$null
  try {$api=Resolve-V27RevitDirectory $InstallDir $Year} catch {}
  Add-Check 'revit.apiPair' ([bool]$api) "Set REVIT_$($Year)_INSTALL_DIR to the matching Revit API directory."
  $addinOk=$false
  $hotOk=$false
  $isHot=$false
  try {
    $target=Get-V27RegistrationPath $env:APPDATA $Year
    $xml=[xml]::new()
    $xml.XmlResolver=$null
    $xml.LoadXml([IO.File]::ReadAllText($target))
    $item=$xml.RevitAddIns.AddIn
    $suffix=if($Year -eq '2027'){''}else{"-revit$Year"}
    $hostDll=Join-Path $Root "v27-hotload\bin\Release\host$suffix\RevitAutoV27.dll"
    $isHot=$item.Assembly -eq $hostDll
    $expected=if($RequireHot -or $isHot){$hostDll}elseif($AssemblyPath){Resolve-V27PackagePath $Root $AssemblyPath}else{Get-V27DefaultDll $Root $Year}
    $addinOk=$item.AddInId -eq '6E95F8A9-7A3D-4B4A-9C4F-93F1D92F31C8' -and $item.FullClassName -eq 'RevitAutoV27.App' -and $item.Assembly -eq $expected -and (Assert-V27Dll $Root $expected $Year) -eq $expected
    if($isHot){$hotOk=[bool](Assert-V27Dll $Root "v27\bin\Release\hot-dev$suffix\RevitAutoV27.dll" $Year)}
  } catch {}
  Add-Check 'addin.registration' $addinOk "Check the per-user manifest and year-specific DLL; rerun install-v27.ps1 -RevitYear $Year when approved."
  if($RequireHot -or $isHot){Add-Check 'hotload.core' $hotOk "Check the matching host/core directories; build with dev-hot-reload.ps1 -RevitYear $Year -NoTrigger."}
  $deps=$false
  try {
    $node=Get-V27Node
    Push-Location (Join-Path $Root 'mcp')
    try {
      & $node --input-type=module -e "import {existsSync} from 'node:fs';try{for (const name of ['@modelcontextprotocol/sdk/server/mcp.js','fast-xml-parser','fflate','zod']) if(!existsSync(new URL(import.meta.resolve(name)))) process.exitCode=1}catch{process.exitCode=1}"
      $deps=$LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath 'revit-custom.mjs' -PathType Leaf)
    } finally {Pop-Location}
  } catch {}
  Add-Check 'mcp.dependencies' $deps 'Check Node.js >=20.11 and run npm ci --ignore-scripts in mcp.'
  $bridge=Get-V27BridgeDiagnostics $Root $Year
  $legacy=$bridge.source -eq 'legacy'
  $valid=$bridge.scanComplete -and (($legacy -and $bridge.legacy.configured) -or $bridge.registeredInstanceCount -gt 0)
  $connected=$bridge.scanComplete -and (($legacy -and $bridge.legacy.loopbackTcp) -or $bridge.listeningInstanceCount -gt 0)
  Add-Check 'bridge.configuration' $valid "Check local settings, registration files for Revit $Year and permissions; keep credentials private."
  Add-Check 'bridge.loopbackTcp' $connected 'Verify the local listener and configured port. TCP only, not an authenticated handshake.'
  [ordered]@{schemaVersion=1;dryRun=$true;mcpInstallNote=(Get-V27McpInstallNote);revitYear=$Year;apiDirectory=$api;hotReload=$isHot;ok=(@($checks | Where-Object {!$_.ok}).Count -eq 0);checks=$checks;bridgeDiagnostics=$bridge} | ConvertTo-Json -Depth 5
}
