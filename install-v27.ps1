param(
  [switch]$RegisterCodex,
  [switch]$RegisterClaudeDesktop,
  [switch]$DisableLegacyClaudeRevit,
  [switch]$CheckOnly,
  [ValidateSet('2025','2026','2027')][string]$RevitYear='2027',
  [switch]$HotReload,
  [string]$RevitInstallDir,
  [string]$AssemblyPath,
  [ValidateSet('Ask','ExactPlanChat','AgentReview')][string]$ModelApprovalMode='Ask',
  [string[]]$AuthorizedDocumentPath=@(),
  [string]$AuthorizationStatement,
  [switch]$DryRun
)
$ErrorActionPreference='Stop'
$root=$PSScriptRoot
. (Join-Path $root 'v27\deployment.ps1')
if($DryRun){
  Get-V27EnvironmentReport $root $RevitYear $RevitInstallDir $HotReload.IsPresent $AssemblyPath
  return
}
if($HotReload){
  if($AssemblyPath){throw 'Do not combine -HotReload with -AssemblyPath.'}
  $hostFolder = if($RevitYear -eq '2027'){'host'}else{"host-revit$RevitYear"}
  $AssemblyPath=Join-Path $root "v27-hotload\bin\Release\$hostFolder\RevitAutoV27.dll"
}
if([string]::IsNullOrWhiteSpace($AssemblyPath)){$AssemblyPath=Get-V27DefaultDll $root $RevitYear}
if($RevitInstallDir){$null=Resolve-V27RevitDirectory $RevitInstallDir $RevitYear}
$resolvedAssembly=Resolve-V27PackagePath $root $AssemblyPath
$expectedHostAssembly = Join-Path $root ("v27-hotload\bin\Release\" + $(if($RevitYear -eq '2027'){'host'}else{"host-revit$RevitYear"}) + "\RevitAutoV27.dll")
if($RevitYear -ne '2027' -and $resolvedAssembly -ne (Get-V27DefaultDll $root $RevitYear) -and $resolvedAssembly -ne $expectedHostAssembly){
  throw "Use the default Revit $RevitYear output to prevent registering a binary for a different year."
}
foreach($otherYear in @('2025','2026','2027')){
  if($RevitYear -ne $otherYear -and $resolvedAssembly -eq (Get-V27DefaultDll $root $otherYear)){
    throw "A Revit $otherYear binary cannot be registered for Revit $RevitYear."
  }
}
if($resolvedAssembly -eq $expectedHostAssembly){
  $coreFolder=if($RevitYear -eq '2027'){'hot-dev'}else{"hot-dev-revit$RevitYear"}
  $null=Assert-V27Dll $root "v27\bin\Release\$coreFolder\RevitAutoV27.dll" $RevitYear
}
$dll=Assert-V27Dll $root $AssemblyPath $RevitYear
$template=Join-Path $root 'v27\RevitAutoV27.addin.example'
[xml]$addin=Get-Content -LiteralPath $template -Raw
if($addin.RevitAddIns.AddIn.FullClassName -ne 'RevitAutoV27.App' -or $addin.RevitAddIns.AddIn.AddInId -ne '6E95F8A9-7A3D-4B4A-9C4F-93F1D92F31C8'){
  throw 'Invalid Revit add-in template.'
}
$addin.RevitAddIns.AddIn.Assembly=$dll
$node=Get-V27Node
$script=Get-V27McpEntry $root $HotReload.IsPresent
if(!(Test-Path -LiteralPath $script -PathType Leaf) -or !(Test-Path -LiteralPath (Get-V27McpEntry $root $false) -PathType Leaf)){
  throw 'MCP entry or worker is missing.'
}
# Dependency resolution uses the package directory, independent of caller cwd.
Push-Location (Join-Path $root 'mcp')
try{
  & $node --input-type=module -e "await import('@modelcontextprotocol/sdk/server/mcp.js'); await import('fast-xml-parser'); await import('fflate'); await import('zod');"
  if($LASTEXITCODE -ne 0){throw 'MCP dependencies are missing or invalid. Run npm ci in the mcp directory.'}
}finally{Pop-Location}
if($RegisterCodex){$codex=(Get-Command codex -ErrorAction Stop).Source}
$runtime=Join-Path $root 'runtime'
$config=Join-Path $runtime 'bridge.json'
$authorizationFile=Join-Path $runtime 'execution-authorization.json'
$settings=$null
if(Test-Path -LiteralPath $runtime){
  $runtimeItem=Get-Item -LiteralPath $runtime -Force
  if(-not $runtimeItem.PSIsContainer -or ($runtimeItem.Attributes -band [IO.FileAttributes]::ReparsePoint)){
    throw 'runtime must be a local directory without a reparse point.'
  }
}
$privateFiles=@($config,$authorizationFile)
foreach($file in $privateFiles){
  if(Test-Path -LiteralPath $file){
    $item=Get-Item -LiteralPath $file -Force
    if($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){
      throw "Expected a regular local file: $file"
    }
  }
}
if(Test-Path -LiteralPath $config -PathType Leaf){$settings=Read-V27BridgeSettings $config}
if($CheckOnly){
  Write-Output "Installation checks passed. Selected DLL: $dll"
  Write-Output 'No runtime credentials, Revit manifest or assistant configuration were changed.'
  return
}
$selectedApprovalMode=$ModelApprovalMode
$installationStatement=$AuthorizationStatement
if($selectedApprovalMode -eq 'Ask'){
  if(Test-Path -LiteralPath $authorizationFile){
    Write-Output 'Existing model authorization retained. No new authorization or per-plan approval setting was created.'
    $selectedApprovalMode='RetainExisting'
  }elseif([Environment]::UserInteractive -and -not [Console]::IsInputRedirected){
    Write-Host 'Model execution approval: 1 = approve each exact plan; 2 = authorize agent review once for specified local test models.'
    Write-Host 'Both modes retain preview review, fresh document checks and single execution. Neither enables automatic saving or restarting.'
    $choice=Read-Host 'Choose 1 or 2 (Enter = 1)'
    if($choice -eq '2'){
      $selectedApprovalMode='AgentReview'
      if($AuthorizedDocumentPath.Count -eq 0){
        $modelScope=Read-Host 'Enter exact existing local .rvt test model paths, separated by |'
        $AuthorizedDocumentPath=@($modelScope.Split('|') | ForEach-Object {$_.Trim()} | Where-Object {$_})
      }
      if([string]::IsNullOrWhiteSpace($installationStatement)){
        $installationStatement='User selected one-time agent review during installation for these exact test models: '+($AuthorizedDocumentPath -join ' | ')+'. No automatic saving or restarting.'
      }
    }elseif([string]::IsNullOrWhiteSpace($choice) -or $choice -eq '1'){$selectedApprovalMode='ExactPlanChat'}
    else{throw 'Unknown approval choice; no installation or model authorization was changed.'}
  }else{
    $selectedApprovalMode='ExactPlanChat'
    Write-Output 'Non-interactive install defaults to exact-plan chat approval. To use an existing user grant, select -ModelApprovalMode AgentReview with exact -AuthorizedDocumentPath and -AuthorizationStatement.'
  }
}
if($selectedApprovalMode -eq 'AgentReview'){
  if($AuthorizedDocumentPath.Count -eq 0 -or [string]::IsNullOrWhiteSpace($installationStatement)){
    throw 'AgentReview requires exact existing local test model path(s) and the user authorization statement. The explicit statement is the initial grant; no additional per-plan approval is requested.'
  }
  if(Test-Path -LiteralPath $authorizationFile){throw 'A model authorization already exists. Reuse it or explicitly revoke/rotate it; the installer will not overwrite it.'}
  if(Test-Path -LiteralPath ($authorizationFile+'.revoked')){throw 'Prior authorization was revoked; explicit review/rotation is required before creating another grant.'}
}elseif($selectedApprovalMode -eq 'ExactPlanChat' -and (Test-Path -LiteralPath $authorizationFile)){
  throw 'An existing authorization is present. Revoke or rotate it explicitly before selecting exact-plan mode; the installer will not silently change it.'
}
# Runtime credentials may be read only by the current Windows account and SYSTEM.
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$systemSid=[Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$allowedSids=@($sid.Value,$systemSid.Value)
if(Test-Path -LiteralPath $runtime){
  Assert-V27PrivateAccessRule (Get-Acl -LiteralPath $runtime) $allowedSids 'runtime'
}
foreach($file in $privateFiles){
  if(Test-Path -LiteralPath $file -PathType Leaf){
    Assert-V27PrivateAccessRule (Get-Acl -LiteralPath $file) $allowedSids ([IO.Path]::GetFileName($file))
  }
}
New-Item -ItemType Directory -Path $runtime -Force | Out-Null
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
$inherit=[Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
$propagate=[Security.AccessControl.PropagationFlags]::None
foreach($identity in @($sid,$systemSid)){$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity,'FullControl',$inherit,$propagate,'Allow'))}
$dirInfo=[IO.DirectoryInfo]::new($runtime)
if([Type]::GetType('System.IO.FileSystemAclExtensions, System.IO.FileSystem.AccessControl')){
  [System.IO.FileSystemAclExtensions]::SetAccessControl($dirInfo,$acl)
}else{
  $dirInfo.SetAccessControl($acl)
}
Assert-V27PrivateAccessRule (Get-Acl -LiteralPath $runtime) $allowedSids 'runtime' -IncludeInherited
foreach($file in $privateFiles){
  if(Test-Path -LiteralPath $file -PathType Leaf){
    Assert-V27PrivateAccessRule (Get-Acl -LiteralPath $file) $allowedSids ([IO.Path]::GetFileName($file)) -IncludeInherited
  }
}
if($selectedApprovalMode -eq 'AgentReview'){
  $authorizationArgs=@((Join-Path $root 'mcp\execution-authorization-setup.mjs'),'--project-root',$root,'--user-authorized','--granted-by','user-installation','--user-statement',$installationStatement)
  foreach($modelPath in $AuthorizedDocumentPath){$authorizationArgs+=@('--document',$modelPath)}
  & $node @authorizationArgs
  if($LASTEXITCODE -ne 0){throw 'Model authorization setup failed; no Revit model command was requested.'}
  Write-Output 'One-time scoped agent-review authorization created. Preview and agent review remain required; a second human approval for each plan is not required within that scope.'
}
if($null -eq $settings){
  $bytes=New-Object byte[] 32
  $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
  try{$rng.GetBytes($bytes)}finally{$rng.Dispose()}
  $token=([Convert]::ToBase64String($bytes)).TrimEnd('=').Replace('+','-').Replace('/','_')
  $settings=[pscustomobject]@{port=8091;token=$token;planLifetimeMinutes=120}
  $handle=[IO.File]::Open($config,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  $utf8=[Text.UTF8Encoding]::new($false)
  try{
    $content=$utf8.GetBytes(($settings | ConvertTo-Json))
    $handle.Write($content,0,$content.Length)
  }finally{$handle.Dispose()}
}
foreach($file in $privateFiles){
  if(Test-Path -LiteralPath $file -PathType Leaf){
    Assert-V27PrivateAccessRule (Get-Acl -LiteralPath $file) $allowedSids ([IO.Path]::GetFileName($file)) -IncludeInherited
  }
}
$manifest=Join-Path $root "runtime\RevitAutoV27-$RevitYear.addin"
$addin.Save($manifest)
$target=Get-V27RegistrationPath $env:APPDATA $RevitYear
New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
if(Test-Path -LiteralPath $target -PathType Leaf){
  Copy-Item -LiteralPath $target -Destination ($target+'.backup-'+[Guid]::NewGuid().ToString('N'))
}
Copy-Item -LiteralPath $manifest -Destination $target -Force
if($RegisterCodex){
  $codex=(Get-Command codex -ErrorAction Stop).Source
  $codexConfig=if($env:CODEX_HOME){Join-Path $env:CODEX_HOME 'config.toml'}else{Join-Path $env:USERPROFILE '.codex\config.toml'}
  $servers=& $codex mcp list --json
  if($LASTEXITCODE -ne 0 -or -not $servers){throw 'Could not inspect Codex MCP registrations.'}
  if(@(($servers | ConvertFrom-Json) | Where-Object { $_.name -eq 'revit-custom' }).Count){
    Write-Host 'Existing Codex revit-custom registration preserved. Verify its path if you moved the checkout.'
  }else{
    if(Test-Path -LiteralPath $codexConfig){Copy-Item -LiteralPath $codexConfig -Destination ($codexConfig+'.backup-'+[guid]::NewGuid().ToString('N'))}
    & $codex mcp add revit-custom --env REVIT_AUTO_SCHEMA_MODE=facade -- $node $script
    if($LASTEXITCODE -ne 0){throw 'Codex MCP registration failed.'}
    $toml=Get-Content -LiteralPath $codexConfig -Raw
    $pattern='(?ms)(\[mcp_servers\.revit-custom\]\r?\n)(.*?)(?=^\[|\z)'
    $toml=[regex]::Replace($toml,$pattern,{param($m) $body=[regex]::Replace($m.Groups[2].Value,'(?m)^\s*(startup_timeout_sec|tool_timeout_sec)\s*=.*\r?\n?','');$m.Groups[1].Value+$body.TrimEnd()+"`r`nstartup_timeout_sec = 15`r`ntool_timeout_sec = 180`r`n`r`n"})
    Set-Content -LiteralPath $codexConfig -Value $toml -Encoding UTF8
  }
}
if($RegisterClaudeDesktop){
  $claudeDir=Join-Path $env:APPDATA 'Claude'
  New-Item -ItemType Directory -Path $claudeDir -Force | Out-Null
  $file=Join-Path $claudeDir 'claude_desktop_config.json'
  $data=if(Test-Path -LiteralPath $file){Get-Content -LiteralPath $file -Raw|ConvertFrom-Json}else{[pscustomobject]@{}}
  if(-not $data.PSObject.Properties['mcpServers']){$data|Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{})}
  $removeLegacy=$DisableLegacyClaudeRevit -and $data.mcpServers.PSObject.Properties['revit-mcp']
  $addEntry= -not $data.mcpServers.PSObject.Properties['revit-custom']
  if(($addEntry -or $removeLegacy) -and (Test-Path -LiteralPath $file)){
    Copy-Item -LiteralPath $file -Destination ($file+'.backup-'+[guid]::NewGuid().ToString('N'))
  }
  if($removeLegacy){$data.mcpServers.PSObject.Properties.Remove('revit-mcp')}
  if($data.mcpServers.PSObject.Properties['revit-custom']){
    Write-Host 'Existing Claude Desktop revit-custom registration preserved. Verify its path if you moved the checkout.'
  }else{
    $data.mcpServers|Add-Member -NotePropertyName 'revit-custom' -NotePropertyValue ([pscustomobject]@{command=$node;args=@($script);env=@{REVIT_AUTO_SCHEMA_MODE='facade'}})
  }
  if($addEntry -or $removeLegacy){$data|ConvertTo-Json -Depth 30|Set-Content -LiteralPath $file -Encoding UTF8}
}
Write-Host (Get-V27McpInstallNote)
Write-Output "RevitAutoV27 manifest installed for Revit $RevitYear. Other year registrations are unchanged."
Write-Output "Suggested MCP entry: $script. Existing registrations keep their own settings."
Write-Output "Load the add-in on the next manual Revit start, then run .\scripts\revit-doctor.ps1 -RevitYear $RevitYear."
if($HotReload){Write-Output 'Use the hot MCP entry for idle worker reloads. Reconnect after changing the proxy itself or client configuration.'}
