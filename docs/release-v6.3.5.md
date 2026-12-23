# RevitAuto v6.3.5

本版修复插件程序集版本号未随发版同步（仍停留在 `0.6.2`）的问题，并将 `revit.bridge.info` 改为动态读取程序集版本，同时新增跨层版本号一致性回归测试，避免后续发版再次遗漏。

> **说明**：广联达 GFC 导出仍处于独立验证阶段，未纳入本版。

## 核心更新

- **同步插件程序集版本号（`v27/RevitAutoV27.csproj`）**：
  - `<Version>` 从 `0.6.2` 更新至 `6.3.5`，与 MCP 包版本及 GitHub Release 标签完全一致；修复状态面板顶部版本标签、构建版本显示及「检查更新」误报新版本的问题。
- **`revit.bridge.info` 动态读取程序集版本（`v27/RevitCommandRouter.cs`）**：
  - 移除硬编码 `version = "0.6.2"`，改用 `StatusViewModel.ParseBuildVersion` 动态提取 `AssemblyInformationalVersionAttribute` 中的版本号，后续仅需维护单一版本源。
- **跨层版本号一致性守护测试（`mcp/tests/version-sync.test.mjs`）**：
  - 每次 `npm test` 自动校验 `mcp/package.json`、`mcp/package-lock.json`（顶层与根包）、`mcp/revit-custom.mjs`（`McpServer`）及 `v27/RevitAutoV27.csproj`（`<Version>`）版本号完全一致，并禁止 `revit.bridge.info` 再次硬编码字面量版本号。
- **版本与清单同步**：
  - 同步更新 `mcp/package.json`、`mcp/package-lock.json`、`mcp/revit-custom.mjs` 至 `6.3.5`，并刷新 `agent-source-manifest.json`。

## 验证与兼容

- **脱敏门禁**：全部新增与修改文件通过 `assertPublicText` 扫描；不含 GFC、模型或私有路径。
- **CoreTests**：隔离工作树 `1,049 / 1,049` 通过（0 失败）。
- **便携 Node/MCP 回归**：隔离工作树 `npm test` `1,138 / 1,138` 通过（含新增 `version-sync.test.mjs`，0 失败、0 跳过）。
- **多版本编译**：Revit 2027（`net10.0-windows`）与 Revit 2025（`net8.0-windows`）隔离 Release 编译均 `0 warnings, 0 errors`。
- **热更与兼容**：通过状态面板「检查更新」或本地热重载更新 `RevitAutoV27-{2027,2025}.dll` 后即可显示 `v6.3.5`，且更新检查不再误报。
