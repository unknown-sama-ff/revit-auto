# A fresh, read-only MCP probe. Only an explicit -InstallSkillFor can add skill files.
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('2025','2026','2027')][string]$RevitYear='2027',
    [string]$RevitInstallDir,
    [switch]$HotReload,
    [switch]$Offline,
    [switch]$Json,
    [ValidateSet('Codex','ClaudeCode','Cursor')][string[]]$InstallSkillFor=@()
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'v27\deployment.ps1')
. (Join-Path $PSScriptRoot 'revit-client-skills.ps1')

$native = Get-V27EnvironmentReport $root $RevitYear $RevitInstallDir $HotReload.IsPresent | ConvertFrom-Json
$useHot = $HotReload.IsPresent -or $native.hotReload
$checks = @{}
foreach ($check in $native.checks) { $checks[$check.code] = $check.ok }
try { $cad = & (Join-Path $PSScriptRoot 'find-cad-console.ps1') }
catch { $cad = [pscustomobject]@{status='probe_failed'; source='unknown'; path=$null} }

$clients = foreach ($client in Get-RevitSkillClients) {
    $selected = $InstallSkillFor -contains $client.name
    $preview = $WhatIfPreference
    if ($selected -and !$preview) {
        $preview = !$PSCmdlet.ShouldProcess($client.skills, 'Install the Revit modeling skill entry')
    }
    [pscustomobject](Set-RevitSkillEntry $client $root $selected $preview)
}

$probe = $null
if (!$WhatIfPreference -and $checks['mcp.dependencies']) {
    $node = Get-V27Node
    $probeArgs = @((Join-Path $root 'mcp\setup-probe.mjs'),$RevitYear)
    if ($useHot) { $probeArgs += '--hot' }
    if ($Offline) { $probeArgs += '--offline' }
    try {
        $raw = & $node @probeArgs
        if ($LASTEXITCODE -eq 0) { $probe = $raw | ConvertFrom-Json }
    } catch { $probe = $null }
}
$hotCore = !$useHot -or $checks['hotload.core']
$installationOk = $checks['revit.apiPair'] -and $checks['addin.registration'] -and $hotCore
$mcpOk = $probe.mcp -and $probe.facade -and $probe.onDemand
$bridgeOk = $installationOk -and $mcpOk -and $probe.bridge -eq 'verified'
$dualHot = $bridgeOk -and $probe.mcpHot -and $probe.nativeHot
$summary = if ($WhatIfPreference) { 'preview' } elseif (!$installationOk -or !$mcpOk) { 'setup_incomplete' }
    elseif ($Offline) { 'offline_verified' } elseif (!$bridgeOk) { 'bridge_unverified' } else { 'bridge_verified' }
$requestedSkillsOk = !@($clients | Where-Object { $_.requested -and $_.status -notin 'installed','shared_entry','would_install' }).Count
$report = [ordered]@{
    schemaVersion=1; status=$summary; revitYear=$RevitYear; preview=[bool]$WhatIfPreference
    installationOk=$installationOk; mcpOk=$mcpOk; bridgeVerified=$bridgeOk; dualHotReload=$dualHot
    nativeChecks=$native.checks; mcp=$probe; cad=$cad; clients=@($clients)
    requestedSkillsOk=$requestedSkillsOk; documentChecked=$false; modelWritesRequested=0
}
if ($Json) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $report | ConvertTo-Json -Depth 8
    return
}

function Write-SetupCheck([string]$Name,[bool]$Ok,[string]$Next) {
    if ($Ok) { Write-Output "[OK] $Name" } else { Write-Output "[--] $Name  $Next" }
}
Write-Output "Revit-Auto $RevitYear | $summary"
Write-SetupCheck 'Revit API' $checks['revit.apiPair'] '指定 -RevitInstallDir，核对安装年份。'
Write-SetupCheck '插件注册与 DLL' $checks['addin.registration'] '检查当前用户的 .addin 是否指向本目录和对应年份。'
if ($useHot) { Write-SetupCheck 'C# 热重载核心文件' $hotCore '检查热重载宿主和核心 DLL。' }
Write-SetupCheck 'Node.js 与 MCP 依赖' $checks['mcp.dependencies'] '需要 Node.js 20.11+，在 mcp 下运行 npm ci --ignore-scripts。'
if ($probe) {
    Write-SetupCheck "MCP 独立会话 $($probe.entry)（可见 $($probe.visibleTools) 个工具）" $probe.mcp '核对服务版本与启动入口。'
    Write-SetupCheck '按需搜索、参数查询与只读调用' ($probe.facade -and $probe.onDemand) "检查 $($probe.failure) 和工具策略。"
    Write-SetupCheck 'MCP 热重载代理' $probe.mcpHot '可选。使用热重载入口并确认环境开关。'
    if ($Offline) { Write-Output '[--] 离线检查未连接 Revit。手动启动 Revit 后去掉 -Offline 再运行本脚本。' }
    else {
        Write-SetupCheck "Revit 身份和版本验证（$($probe.bridge)）" $bridgeOk '检查插件加载与版本，多实例时先用 revit_target_list 确认目标。'
        Write-SetupCheck '双热重载就绪' $dualHot '可选。核对插件面板热重载开关、宿主及 MCP 入口。'
    }
} elseif (!$WhatIfPreference) { Write-Output '[--] 未能启动独立 MCP 探测，请检查 Node.js、依赖和入口文件。' }
if ($cad.status -eq 'verified') { Write-Output "[OK] AutoCAD Core Console（签名已验证，未试读图纸） $($cad.path)" }
else { Write-Output "[--] CAD 可选组件 $($cad.status)。直接预检 DWG 时可指定 REVIT_AI_DWG_CONSOLE_PATH，或复用预检 JSON。" }
foreach ($client in $clients) {
    $found = if ($client.detected) { '检测到客户端线索' } else { '未检测到客户端' }
    Write-Output "[$($client.client)] $found | Skill $($client.status)"
    if ($client.requested -or $client.detected) { Write-Output "  $($client.path)" }
}
if (!$requestedSkillsOk) { Write-Output '[--] 所选技能未全部安装。请核对已有文件、链接或权限，未自动覆盖或扩大权限。' }
Write-Output '可选安装建模技能：-InstallSkillFor Codex,ClaudeCode,Cursor（按需选择，保留已有文件）。'
Write-Output '范围仅限本目录，不代表当前 AI 客户端已连接。未检查项目可编辑性，未写入模型。'
