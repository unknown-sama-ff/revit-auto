# RevitAuto v0.6.2

本版为 `v0.6.1` 之后的综合能力更新，整合近期已完成并通过回归验证的全部非 GFC 改进：防漏建四层门禁与按需审计、窗族原生 EQ 居中约束与受控换型、BOQ 国标门窗洞口面积修正与工程量体检、钢结构精度审计与族几何微调、阶段检查点保存实机修复，以及多版本兼容矩阵、纯 Node 矢量 PDF 质检/离线 IFC4-IDS 校验、多实例桥接发现与步骤 `$ref` 链式引用等能力。

> **说明**：广联达 GFC 导出功能目前处于 GTJ 实机验证阶段，**本版不含 GFC**，将于 `v0.7.0` 独立发布。

## 核心更新

- **防漏建四层门禁与按需审计**：新增 `revit_cad_completeness_diff`、`zero-omission-gate`、`cad-expected-scope`、`cad-completeness-diff`、`cad-scope-matching`、`completeness-review` 与原生 `CompletenessAuditRules/Service`、`ModelAuditScope`。支持 `auditScope`（`full` / `overview` / `architecture` / `completeness`）按需审计；`fast` 返回非阻塞清单，`precision` 对未解决 P0 或缺失/错版证据强制拦截。
- **窗族原生 EQ 居中与受控换型**：修复窗模板无预置中心参照面时的居中逻辑，改用经核实的内外墙面建立原生 EQ 等分约束；`frameNormalOffsetMm` 默认居中并支持显式 `−100～+100 mm`。受控换型保留宿主、洞口、窗台与开启语义，2D/3D 证据不足或偏差超过 `2 mm` 时 fail-closed 拦截。
- **BOQ 国标门窗洞口面积与工程量体检**：保留原 `areaM2` 语义不变，为门窗新增 `openingAreaM2` / `openingWidthM` / `openingHeightM` / `openingAreaSource`（参数优先，缺失时编号降级解析）；新增 `healthCheck` 只读体检（表皮/洞口偏差、缺失宿主、零体量构件、品类零项提醒、重叠薄板提示），导出 XLSX 新增 `BOQ体检` 工作表并兼容 CAD 预期数量对账；`revit_delivery_readiness` 新增可选体检字段（`precision` 阻断、`fast` 警告）。
- **钢结构精度审计与族几何微调**：增强 `ArchitecturalGeometryAuditRules/Service`（过渡梁/接头对齐、基准阶跃、`SelectBoundedTipSamples`、世界包围盒预筛与端头埋入检测），新增 `mcp/steel-bearing.mjs` 双侧支承与焊缝核查，以及 `v27/FamilyDatumService.cs`（隔离族几何读取与事务内受控微调）；修复叠墙反坎误报并识别多坡屋面真实坡面/檐口/屋脊。
- **阶段检查点保存实机修复**：修复 `StageCheckpointCollision`（排除 `OST_CoordinateSystem`）与 `StageCheckpointSaveService` 同阶段撤销追踪，完成隔离副本保存前备份与核验。
- **平台与工程化升级（自 `v0.6.1` 以来的全部主线改进）**：
  - 双语状态 UI、出图自动避让、全专业 IFC4/BOQ、桥接健康诊断与 3D 协调路由预检；
  - CAD 坐标保护与核心聚集区建议、重力排水解析、GB 50500 BOQ 导出模板；
  - 视图标高/轴网气泡分层排布（`datum_bubble_lanes`）与 MCP 工具分组（`tool-profiles`）；
  - 纯 Node 矢量 PDF 质检/明细表提取与离线 IFC4/IDS 验证器；
  - 多实例 Revit 自动发现、弹窗策略开关、只读 API 帮助；
  - 计划步骤 `$ref` 链式引用、房间装修/拆分/土方、图例生成、视图局部检查；
  - Revit 2025–2027 兼容矩阵硬化与共享路由收口。

## 验证与兼容

- **CoreTests**：`1,049 / 1,049` 通过（0 失败）。
- **便携 Node/MCP 回归**：公开脱敏包 `mcp/tests` `1,103 / 1,103` 通过（0 失败、0 跳过）；连同 `native-dwg-export` 与 `prepare-agent-source` 合计 `1,113` 项（`1,107` 通过、`0` 失败、`6` 跳过）。
- **隔离编译**：Revit 2027（`.NET 10`）与 Revit 2025（`.NET 8`）Release 构建均 **0 警告、0 错误**。
- **发布附件**：`RevitAutoV27-2027.dll`、`RevitAutoV27-2025.dll`、`checksums.sha256`（仅含公共脱敏源码与双版本插件 DLL，不含 GFC、模型或私有路径）。

## 已知边界

- Revit 2026 当前无本地真实 SDK 实机编译验证。
- 钢结构支承核查、`FamilyDatumService` 及门窗换型在不同项目族库/墙厚下仍需按首件验证后推广。
- 本版不含 GFC 导出；`v0.7.0` 计划在完成 实机算量软件验收后独立发布。
