import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const theme = source('v27/ObsidianPrismTheme.cs');
function methodBody(file, name) {
  const match = file.match(new RegExp('^    (?:internal|private) [^\\r\\n]*?\\b' + name +
    '\\([^\\r\\n]*\\)\\s*\\{([\\s\\S]*?)^    \\}', 'm'));
  assert.ok(match, 'Missing implementation of ' + name);
  return match[1];
}
test('panel uses system monospace fonts, closes failed windows and reports a failed open to the host',()=>{
  assert.match(theme,/MonoFont .*new\("Consolas, Microsoft YaHei UI"\)/);
  assert.doesNotMatch(theme, /new\("Cascadia Code/);
  const launch=source('v27/ConnectionStatus.cs');
  assert.match(launch,/StatusPanelStartup\.Open\(ShowWindow, CloseStatusWindow, ObsidianPrismTheme\.TryUseFallbackFonts/);
  assert.match(launch,/CloseStatusWindow\(\);\s*Log\.Write\("Status panel could not open:[^}]+return Result\.Failed;/);
});
test('status panel uses composited system chrome and frozen palette without whole-window animation', () => {
  const panel = source('v27/ObsidianPrismStatusWindow.cs');
  assert.match(panel, /using static RevitAutoV27\.ObsidianPrismTheme;/);
  assert.match(panel, /WindowChrome\.SetWindowChrome/);
  assert.match(panel, /SourceInitialized\s*\+=.*ApplyNativeCorners\(new WindowInteropHelper\(this\)\.Handle\)/);
  assert.match(methodBody(theme,'ApplyNativeCorners'),
    /!OperatingSystem\.IsWindowsVersionAtLeast\(10, 0, 22000\)\) return;[\s\S]*DwmSetWindowAttribute\(hwnd, DwmWindowCornerPreference, DwmRound/);
  assert.doesNotMatch(panel + theme, /AllowsTransparency\s*=\s*true|DropShadowEffect|BeginAnimation\(OpacityProperty/);
  for (const method of ['CreateShellBrush','CreatePrimaryGlassBrush','CreateSpecularBorderBrush','CreateActiveGlassPillBrush','FreezeBrush']) {
    assert.match(methodBody(theme,method),/brush\.Freeze\(\);\s*return brush;/);
  }
  const backdrop = methodBody(panel,'BuildAnimatedAuroraBackdrop');
  assert.match(backdrop,/lowerGlowLeft\.Freeze\(\)/);
  assert.match(backdrop,/lowerGlowRight\.Freeze\(\)/);
  const manifest = JSON.parse(source('agent-source-manifest.json'));
  const manifestPaths = new Set(manifest.files.map(f => f.path));
  for (const name of ['ObsidianPrismStatusWindow','ObsidianPrismTheme'])
    assert.ok(manifestPaths.has('v27/' + name + '.cs'));
});
test('hot reload has exact tooltip, a local toggle and a bridge readback even without an active model', () => {
  const panel = methodBody(source('v27/ObsidianPrismStatusWindow.cs'),'BuildHotReloadRow');
  const context = source('v27/RevitQueryService.cs');
  assert.match(panel, /CreateInfoBadge\(\s*L\("热重载", "Hot Reload"\)/);
  assert.match(methodBody(theme,'CreateInfoBadge'),/Text = "ⓘ"[\s\S]*ToolTip = CreatePrismToolTip\(title, body\)/);
  assert.match(panel, /available && HotReloadPreference\.Read\(RuntimeFiles\.DirectoryPath\)/);
  assert.match(panel, /if \(!available \|\| !hotReloadDirty\) return true;/);
  assert.match(panel, /ToolTip = CreatePrismToolTip\(null, available\s*\?\s*L\("\u5f00\u542f\u6216\u5173\u95ed Agent \u70ed\u91cd\u8f7d", "Toggle Agent hot reload"\)/);
  assert.match(panel, /HotReloadPreference\.Write\(RuntimeFiles\.DirectoryPath, toggle\.IsChecked == true\)/);
  assert.match(context, /active = false, modelingMode, modelingPolicy, hotReloadAvailable, hotReloadEnabled/);
  assert.match(context, /active = true, modelingMode, modelingPolicy, hotReloadAvailable, hotReloadEnabled/);
});
test('hot host and command-line triggers honor the shared switch and are in the public allowlist', () => {
  const host = source('v27-hotload/HotHostApp.cs');
  const script = source('dev-hot-reload.ps1');
  const manifest = JSON.parse(source('agent-source-manifest.json'));
  const manifestPaths = new Set(manifest.files.map(f => f.path));
  assert.match(host, /HotReloadPreference\.Read[\s\S]*ReloadCoreNow\("auto-trigger"\)/);
  assert.match(host, /ReloadCoreNow\(string reason\)[\s\S]*?if \(!HotReloadPreference\.Read/);
  assert.match(script, /if \(-not \$NoTrigger\)\s*\{\s*Assert-HotReloadEnabled[\s\S]*?Set-Content -LiteralPath \$trigger/);
  assert.doesNotMatch(script, /[A-Za-z]:\\\\/);
  for (const file of ['v27-hotload/HotHostApp.cs','v27-hotload/RevitAutoV27.HotHost.csproj','dev-hot-reload.ps1'])
    assert.ok(manifestPaths.has(file));
  assert.ok(manifestPaths.has('v27/HotReloadPreference.cs'));
  assert.ok(manifestPaths.has('v27/ExecutionAuthorizationPreference.cs'));
});

test('status panel separates standing write approval from modeling mode and reads/writes ExecutionAuthorizationPreference', () => {
  const panel = source('v27/ObsidianPrismStatusWindow.cs');
  const context = source('v27/RevitQueryService.cs');
  assert.match(panel, /Text = L\("\u514d\u9010\u6b21\u6279\u51c6", "Auto-Approve Plans"\)/);
  assert.match(panel, /ToolTip = CreatePrismToolTip\(null, initial\.CanToggle/);
  assert.ok(panel.includes('ExecutionAuthorizationPreference.Read(RuntimeFiles.DirectoryPath)'));
  assert.ok(panel.includes('ExecutionAuthorizationPreference.Write('));
  assert.match(context, /hotReloadEnabled, standingAuthorization/);
});

test('the hot host exposes only the status Ribbon button', () => {
  const host = source('v27-hotload/HotHostApp.cs');
  assert.equal((host.match(/panel\.AddItem\(/g) ?? []).length, 1);
  assert.match(host, /ToolTip = "查看 Revit-Auto 本地桥接与当前模型状态"/);
  assert.doesNotMatch(host, /RevitAutoHotReload|class HotReloadCommand/);
});
