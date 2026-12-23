# RevitAuto v6.3.3

本版在 `v6.3.2` 基础上完善 CAD↔Revit 只读审查链路的 3 项防误报与可观测性防护，进一步降低大偏移误配、深梁跨跨误传播与 BOQ 明细截断带来的盲区。

> **说明**：本版仅改动 MCP / JS 审查与识别层；C# DLL 与 `v6.3.2` 保持兼容并随发布包重新隔离编译提供校验和。广联达 GFC 导出仍未纳入本版。

## 核心修复

- **大偏移异宽梁保护（`mcp/cad-element-matcher.mjs`）**：
  - 梁配对中若中心偏移 `> 800 mm` 且截面宽度差 `>= 150 mm`，不再强行报为截面不符，改为透明计入 `ambiguousSkippedCount`，避免邻梁误配产生假阳性。
- **Pass 4B 深梁/转换梁保护（`mcp/cad-structural-solver.mjs`）**：
  - `extractStructuralBeams` 的共线连续跨传播默认不传播 `h >= 1200 mm` 的深梁/转换梁（可通过 `maxCollinearPropagateDepthMm` 配置），此类构件仅接受直接标注。
- **BOQ 明细截断计数警示（`mcp/cad-model-review.mjs`）**：
  - `model_boq_truncated` 警示补充 `已返回 X / Y 项` 具体数量，便于定位被截断的末尾类别。
- **回归测试（`mcp/tests/cad-element-matcher.test.mjs`、`mcp/tests/cad-structural-solver.test.mjs`）**：
  - 新增大偏移异宽梁跳过、深梁不跨跨传播与 BOQ 截断计数警示 3 条回归用例。

## 验证与兼容

- **脱敏门禁**：全部新增与修改文件通过 `assertPublicText` 扫描；不含 GFC、模型或私有路径。
- **CoreTests**：`1,049 / 1,049` 通过（0 失败）。
- **便携 Node/MCP 回归**：`1,134 / 1,134` 通过（0 失败、0 跳过，143 个工具）。
- **隔离编译**：Revit 2027（`.NET 10`）与 Revit 2025（`.NET 8`）Release 构建均 **0 警告、0 错误**。
- **发布附件**：`RevitAutoV27-2027.dll`、`RevitAutoV27-2025.dll`、`checksums.sha256`。

## 已知边界

- Revit 2026 当前无本地真实 SDK 实机编译验证。
- 广联达 GFC 导出仍处于独立验证阶段，未纳入本版。
