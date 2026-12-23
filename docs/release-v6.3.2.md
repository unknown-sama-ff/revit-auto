# RevitAuto v6.3.2

本版在 `v6.3.1` 基础上新增 **Pass 4B** 多跨连续梁共线截面标注传播规则，显著减少国标 `22G101` / PKPM 图纸仅在单跨标注梁截面时导致的未绑定跳过。

> **说明**：本版仅改动 MCP / JS 结构识别层；C# DLL 与 `v6.3.1` 保持兼容并随发布包重新隔离编译提供校验和。广联达 GFC 导出仍未纳入本版。

## 核心改进

- **Pass 4B 多跨连续梁共线标注传播（`mcp/cad-structural-solver.mjs`）**：
  - `extractStructuralBeams` 对直接命中的原位/集中标注标记 `sectionEvidenceSource = 'direct_callout'`。
  - 在不跨宽度的前提下（双线间距偏差 `<= 30 mm`、中心线法向偏差 `<= 80 mm`、方向一致 `|cos| >= 0.996`、单跳间隙 `<= 12000 mm`），将直接标注沿共线连续梁跨传播，标记 `sectionEvidenceSource = 'collinear_span_propagation'` 并输出 `propagatedCalloutCount`。
  - 不同宽度的平行邻梁不会误继承截面。
- **回归测试（`mcp/tests/cad-structural-solver.test.mjs`）**：
  - 新增共线多跨连续梁截面传播与平行异宽梁隔离回归用例。

## 验证与兼容

- **脱敏门禁**：全部新增与修改文件通过 `assertPublicText` 扫描；不含 GFC、模型或私有路径。
- **CoreTests**：`1,049 / 1,049` 通过（0 失败）。
- **便携 Node/MCP 回归**：`1,131 / 1,131` 通过（0 失败、0 跳过，143 个工具）。
- **隔离编译**：Revit 2027（`.NET 10`）与 Revit 2025（`.NET 8`）Release 构建均 **0 警告、0 错误**。
- **发布附件**：`RevitAutoV27-2027.dll`、`RevitAutoV27-2025.dll`、`checksums.sha256`。

## 已知边界

- Revit 2026 当前无本地真实 SDK 实机编译验证。
- 广联达 GFC 导出仍处于独立验证阶段，未纳入本版。
