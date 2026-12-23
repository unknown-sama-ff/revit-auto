# RevitAuto v6.3.1

本版在 `v6.3.0` 基础上修复只读 CAD↔Revit 审查与结构图识别中的两项高影响误报根因，显著提升梁/柱截面核对准确率。

> **说明**：本版仅改动 MCP / JS 识别与配对层；C# DLL 与 `v6.3.0` 保持兼容并随发布包重新隔离编译提供校验和。广联达 GFC 导出仍未纳入本版。

## 核心修复

- **梁截面标注宽距硬过滤（`mcp/cad-structural-solver.mjs`）**：
  - `extractStructuralBeams` 绑定 `截面` 文字标注时，由原先仅加惩罚分改为硬过滤：若文字声明宽度 `min(b, h)` 与实际 `BEAM` 双线间距偏差 `> 30 mm`（可通过 `maxWidthMismatchMm` 配置），直接跳过，杜绝混层柱标注或邻梁标注串位污染梁截面。
  - 无宽距匹配文字的梁保持 `depthMm: null`，在算量与配对中诚实归入 `explicitSection: false`（待人工复核）。
- **多层合图收阶/齐边套嵌柱轮廓归并（`mcp/cad-structural-solver.mjs`、`mcp/cad-concrete-takeoff.mjs`、`mcp/cad-element-matcher.mjs`）**：
  - `extractStructuralColumns` 识别中心距 `<= 100 mm` 或尺寸不同且重叠面积 `>= 70%` 的同位套嵌 `COLU` 矩形（如齐边收阶截面），保留最大截面为主截面，其余收入 `alternateSections`（同尺寸且中心距 `> 100 mm` 的独立柱保持不合并）。
  - `cad-concrete-takeoff.mjs` 透传 `alternateSections`；`cad-element-matcher.mjs` 核对柱截面时若模型匹配主截面或任一套嵌收阶截面（±25 mm）即判一致，同时消除重复套嵌柱导致的 CAD 柱数量虚高。
- **回归测试（`mcp/tests/cad-structural-solver.test.mjs`、`mcp/tests/cad-element-matcher.test.mjs`）**：
  - 新增错宽柱标注拦截 + 宽匹配标注绑定、齐边套嵌收阶柱归并与 `alternateSections` 保留、配对器认可收阶柱截面 3 条回归用例。

## 验证与兼容

- **脱敏门禁**：全部新增与修改文件通过 `assertPublicText` 扫描；不含 GFC、模型或私有路径。
- **CoreTests**：`1,049 / 1,049` 通过（0 失败）。
- **便携 Node/MCP 回归**：`1,130 / 1,130` 通过（0 失败、0 跳过，143 个工具）。
- **隔离编译**：Revit 2027（`.NET 10`）与 Revit 2025（`.NET 8`）Release 构建均 **0 警告、0 错误**。
- **发布附件**：`RevitAutoV27-2027.dll`、`RevitAutoV27-2025.dll`、`checksums.sha256`。

## 已知边界

- Revit 2026 当前无本地真实 SDK 实机编译验证。
- 广联达 GFC 导出仍处于独立验证阶段，未纳入本版。
