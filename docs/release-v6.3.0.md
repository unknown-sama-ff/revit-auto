# RevitAuto v6.3.0

本版在 `v0.6.2` 基础上新增**严格只读的 CAD 图纸 vs 既有 Revit 模型审查与混凝土工程量对账引擎**，并升级原生 BOQ 材质明细提取、楼梯实体体积兜底、2D 直方图逐构件一对一空间配对及大 DWG 预检超时上限。

> **说明**：本版保持严格只读审查能力，不含广联达 GFC 导出（GFC 仍处于独立实机验证阶段）。

## 核心更新

- **只读 CAD↔Revit 混凝土审查与对账引擎（`revit.cad.model_review`）**：
  - 新增 `mcp/cad-model-review.mjs`，支持按构件类别分批拉取完整 `revit.boq.extract`（规避 2,000 行默认截断），自动剔除砌块/砖墙与幕墙/饰面墙，检测“以钢代砼”、面层/保温层遮蔽、零体积楼梯、楼层标高偏差及非标多余标高。
  - 自动分离 `SITE` 室外地坪与主体楼板对比，分离屋面层与主体楼板。
  - 一键输出简体中文 Markdown 审查报告（`review-report.md`）、结构化 JSON（`review-data.json`）以及含实时 `SUM`/差值/偏差率公式的 6 工作表 Excel 对账簿（`review-reconciliation.xlsx`）。
- **独立结构 CAD 混凝土工程量估算器（`mcp/cad-concrete-takeoff.mjs`）**：
  - 自动解析结构设计说明（未注板厚、未注柱/次梁截面、混凝土强度等级、桩长/承台高），独立提取正交轴网（`AXIS`）与现浇墙成对平行线（`WALL`），按图幅主结构标高绑定楼层。
  - 分项估算柱、梁（明确标注与未注次梁分离、超长梁线预警）、主体楼板、屋面、现浇墙与基础（缺依据时诚实标记 `unknown`，支持 `pileLengthOverrideMm` / `capHeightOverrideMm` 补录）。
- **逐构件一对一空间配对器（`mcp/cad-element-matcher.mjs`）**：
  - 采用方向与跨度感知的 **2D 成对偏移直方图投票（3×3 邻域聚合 + 两轮中位数细化）**，避免退台/外凸构件导致的包围盒偏移失真。
  - 输出柱/梁各层配准精度、跨楼层抽样的疑似漏建/模型多出/截面不符清单、高频截面不符模式统计，并隔离未注次梁默认规则（`fallbackSkippedCount`）避免假警报。
- **原生 BOQ 材质明细与楼梯实体体积兜底（`v27/BoqExtractService.cs`）**：
  - 基于 `GetMaterialIds` / `GetMaterialVolume` / `GetMaterialArea` 输出精确 `concreteVolumeM3`（剥离防潮层、保温隔热层、饰面层等非现浇混凝土层）。
  - 对 `OST_Stairs` 等 `HOST_VOLUME_COMPUTED` 返回 0 的类别启用 `Solid.Volume`（含 `GetStairsRuns` / `GetStairsLandings`）兜底求和。
  - 为实体算量类别补充 `boundsMm`（`min/max/center`）及 `mark`/`typeMark` 供一对一空间定位。
- **稳定性与大 DWG 预检修复**：
  - 修复 `mcp/cad-semantic-extractor.mjs` 在 >12 万图元时的 `push(...map)` 调用栈溢出。
  - 修复 `mcp/cad-model-review.mjs` 读取 `runCadPreflight` 返回路径 `sourceEvidence.geometryJsonlPath`。
  - 将 `mcp/cad-preflight.mjs` 与 `tools/inspect-cad-preflight.ps1` 的 `timeoutSeconds` 上限统一放宽至 `900` 秒。

## 验证与兼容

- **脱敏门禁**：新增与修改的 14 个文件全部通过 `assertPublicText` 敏感信息扫描；不含 GFC、模型或私有路径。
- **CoreTests**：`1,049 / 1,049` 通过（0 失败）。
- **便携 Node/MCP 回归**：`1,117 / 1,117` 通过（0 失败、0 跳过，143 个工具）。
- **隔离编译**：Revit 2027（`.NET 10`）与 Revit 2025（`.NET 8`）Release 构建均 **0 警告、0 错误**。
- **发布附件**：`RevitAutoV27-2027.dll`、`RevitAutoV27-2025.dll`、`checksums.sha256`。

## 已知边界

- Revit 2026 当前无本地真实 SDK 实机编译验证。
- 广联达 GFC 导出仍处于独立验证阶段，未纳入本版。

