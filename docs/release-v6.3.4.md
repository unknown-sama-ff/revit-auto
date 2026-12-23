# RevitAuto v6.3.4

本版在 `v6.3.3` 基础上增强 CAD↔Revit 只读混凝土审查链路的准确性与易用性（DWG SHA-256 缓存复用、未注梁伪影过滤、物理梁板重叠扣减与毛/净双口径报告），并修复状态面板「运行统计」文本截断问题。

> **说明**：广联达 GFC 导出仍处于独立验证阶段，未纳入本版。

## 核心更新

- **DWG SHA-256 缓存自动复用（`mcp/cad-model-review.mjs`）**：
  - 新增 `findCachedCadGeometryBySha256` 并集成至 `loadCadTakeoffFromPaths`：命中匹配 `manifest.json`（校验 `sourceSha256After/Before` 与非空 `geometry.jsonl`）时，即使 `extractDwg: false` 也会直接复用，避免重复启动 `accoreconsole.exe`，并在报告中显式记录缓存命中。
- **未注 CAD 梁伪影过滤（`mcp/cad-concrete-takeoff.mjs`）**：
  - 默认开启 `filterUnannotatedArtifacts = true`：仅过滤无标注截面且宽 `> 600 mm` 或跨度 `< 1 m` / `> 15 m` 的平行线/外框伪影，全部明标截面梁 100% 保留；过滤明细写入 `beamTakeoff.artifactFilter` 与报告备注。
- **物理公式梁板重叠扣减与毛/净双口径对比（`mcp/cad-concrete-takeoff.mjs`、`mcp/cad-model-review.mjs`）**：
  - 结构梁参考净量由写死 `0.92` 升级为基于图纸自身参数的物理扣减系数：`1 - 默认板厚 / 明标梁加权均高`（范围 `0.76~0.92`，缺参数时回退 `0.92`）。
  - 审查结果 `quantityRows`、Markdown 报告与 XLSX 汇总表同步新增 **`模型毛量 (m³)`**（结构梁按 `b×h×L` 估算）与 **`毛差%`**，与三维布尔净量并行对照。
- **状态面板「运行统计」自动换行（`v27/ObsidianPrismStatusWindow.cs`）**：
  - `AddMetricCell` 增加 `wrap` 参数并为 `bridgeHealthValueText` 开启自动换行（`FontSize = 13.5`、`TextTrimming.None`），避免峰值耗时被 `·...` 截断。
- **回归测试（`mcp/tests/cad-model-review.test.mjs`）**：
  - 新增 DWG SHA-256 缓存命中/字节变更失效、未注伪影过滤与明标大梁保留、毛/净双口径对比 3 条回归用例。

## 验证与兼容

- **脱敏门禁**：全部新增与修改文件通过 `assertPublicText` 扫描；不含 GFC、模型或私有路径。
- **CoreTests**：隔离工作树全量通过（0 失败）。
- **便携 Node/MCP 回归**：隔离工作树 `npm test` 全量通过（0 失败）。
- **隔离编译**：Revit 2027（`.NET 10`）与 Revit 2025（`.NET 8`）Release 构建均 **0 警告、0 错误**。
- **发布附件**：`RevitAutoV27-2027.dll`、`RevitAutoV27-2025.dll`、`checksums.sha256`。

## 已知边界

- Revit 2026 当前无本地真实 SDK 实机编译验证。
- 广联达 GFC 导出仍处于独立验证阶段，未纳入本版。
