# RevitAuto v6.4.0

本版完成全量 Pro 级 BIM 能力闭环升级、多模块 CAD/BOQ/MEP 离线引擎深度提速与防错加固，并在 Revit 2027 实机完成端到端验收及入口门禁修复。公开 MCP 工具总数扩展至 **163 个**（全量 `tools/list` 仍控制在 `< 512 KiB` 预算内，`core / facade` 保持轻量）。

> **说明**：广联达 GFC 导出仍处于独立验证阶段，未纳入本版。

## 一、核心底座与安全守卫升级

- **元素级 `UniqueId` 身份守卫与单位防呆**（`v27/ElementIdentityGuardRules.cs`、`v27/ElementIdentityGuardService.cs`、`v27/UnitSanityRules.cs`）：
  - 写入操作支持可选 `identity` / `expectedUniqueId` / `expectedUniqueIds` / `expectedCategory` / `expectedType`，在 `PlanRules.Validate` 预校验并通过 `ModelExecutor` 真机核验；工作共享文档删除操作强制要求显式 `UniqueId`。
  - `UnitSanityRules` 拦截建筑量级单位混淆（如误将 `3000 mm` 传入 `3000 m`）并返回建议单位。
- **协作式预算与诚实部分账本**（`v27/CooperativeBudgetRules.cs`、`v27/NeverStartedProofRules.cs`）：
  - `revit_search` 支持 `cooperative: { uiBudgetMs, maxUnits, cursor }` 按 `ElementId` 升序分段扫描并返回 `partial`、`coverageComplete`、`measuredAccount` 与 `nextCursor`。
  - `revit_delivery_readiness` 强制拦截任何 `partial === true` 或 `coverageComplete === false` 的回执；队列锁下未进入 UI 线程即中止的请求附带 `neverStarted: true, provenUnderQueueLock: true` 证明。
- **跨会话失败记忆、隔离闸门与企业策略**（`mcp/repair-memory.mjs`、`mcp/assumptions.mjs`、`mcp/template-kit.mjs`、`mcp/enterprise-policy.mjs`）：
  - 新增宿主常驻工具 `revit_repair_memory`（脱敏观察/建议/隔离/解除）与 `revit_template_kit`（样板目录校验与 0.5 mm 容差名义尺寸检索）。
  - 新增本地企业策略模块与示例配置（`examples/enterprise-policy.example.json`、`scripts/apply-enterprise-policy.ps1`）。
- **现代 MCP 协议补齐**（`mcp/mcp-prompts.mjs`、`mcp/impact-preview-app.mjs`、`mcp/parent-lifetime.mjs`、`mcp/compact-response.mjs`）：
  - 新增 5 个标准 MCP Prompts（兼容客户端省略空 `arguments`），注册交互式影响预览资源 `ui://revit-auto/impact-preview`（`text/html;profile=mcp-app`），并在 `revit_bridge_health` 增加 `staleServer` 版本漂移检测与 `werCrashDumps` 崩溃转储排查。

## 二、全量 Pro 级扩展与 13 项新增原生写入操作

- **闭档批量只读审计与三角网导出**：新增 `revit_document_batch`（支持 1–100 个闭档 `.rvt` 只读巡检，严格拒绝当前已打开文档，始终无修改关闭）与 `revit_export_mesh_json`（导出带 `elementId`/`uniqueId` 溯源的米制三角网）。
- **既有 `.rfa` 族无损检查与编辑重载**：新增 `revit_family_inspect`（只读提取族参数、公式、类型表与子类别）与计划写操作 `edit_family_and_reload`。
- **合模协调、BCF 与规范审计**：新增 `revit_bcf_exchange`（原生读写 BCF 2.1 / 3.0 `.bcf/.bcfzip` 及碰撞导出）、`revit_federation_audit`（链接基点/测量点/真北/标高/轴网偏差体检）、`revit_audit_support_access`（无支座梁端/无楼板房间/门净宽审计）与 `copy_elements_from_link`。
- **IFC 交付闭环、点云逆向、配筋与 4D/预算对账**：新增 `revit_deliver_ifc`、`revit_ifc_to_bim_plan`、`revit_mep_fixture_connect_plan`、`revit_rebar_plan`、`revit_rebar_audit`、`revit_point_cloud_sample`、`revit_point_cloud_plan`、`revit_landxml_toposolid_plan`、`revit_schedule_4d_link`、`revit_budget_compare`、`revit_selection_validate_ids`（防调包铁律）与 `revit_workshared_relinquish`。
- **新增几何/视图/分组原生写入操作**：新增 `set_wall_curve`、`repair_sheet_viewports_outside`、`copy_view_graphics`、`rectangularize_walls`、`split_by_level`、`split_floor_loops`、`embed_floors_in_toposolid`、`grade_toposolid_around_floors`、`copy_slab_elevations`、`ungroup_and_mark`、`regroup_by_param`，并修复 `PlanRules.Validate` 入口白名单与 `CheckReferences` 身份字段豁免。

## 三、CAD 审查、结构求解、MEP 与 BOQ/XLSX 深度优化

- **CAD 配对与算量引擎加固**（`cad-element-matcher.mjs`、`cad-concrete-takeoff.mjs`、`cad-model-review.mjs`、`cad-structural-solver.mjs`、`cad-spatial-query.mjs`）：
  - 引入 `isNearlyAligned` 容错微小水平/竖直制图抖动，改用 2D 均匀空间网格与方向分桶实现数学等价提速（单次扫描分图与配对无回归）。
  - 修复基础承台方量在缺 `rectangle` 时恒为 0 的缺陷；提升大项目梁/柱配对上限；补齐多楼层柱平面范围绑定与结构剪力墙/设计说明解析；修复 `revit_cad_query({ textQuery })` 检索属性块 `a[].val` 盲区。
- **MEP、楼梯、墙体拓扑与板轮廓闭合加固**（`mep-autoconnect-planner.mjs`、`cad-stair-solver.mjs`、`cad-topology-solver.mjs`、`cad-slab-roof-closure.mjs`）：
  - 拦截三通/四通共线退化支管、防止 `opId` 冲突、既有接口按 3D 最近邻匹配；对称修复平行墙断连接；增加 AABB 求交剪枝与非流形轮廓防死循环上限。
- **XLSX 写入器与 BOQ 计价 CSV 硬化**（`xlsx-writer.mjs`、`boq-export.mjs`）：
  - 自动剥离非法 XML 1.0 控制字符、处理 `NaN`/`Infinity` 与保留表名；`parsePricingCsv` 升级为 RFC-4180 状态机解析器以支持带引号多行项目特征描述。

## 四、验证与真机验收摘要

- **脱敏与清单门禁**：全树通过 `tools/prepare-agent-source.mjs` 与 `assertPublicText` 校验，零隐私命中、零 GFC 残留。
- **C# CoreTests**：公开源码树全量通过（含 `PlanRules.Validate` 13 项新写操作与身份守卫回归）。
- **便携 Node/MCP 测试**：全量通过（含 `horizun-absorption`、`pro-parity-and-exchange`、`version-sync` 与 CAD/BOQ/MEP 回归）。
- **多版本编译**：Revit 2027（`net10.0-windows`）与 Revit 2025（`net8.0-windows`）隔离 Release 编译均 `0 warnings, 0 errors`。
- **Revit 2027 实机只读/预演验收**：在大体量真实多楼层模型上完成热重载验证，实测通过 `revit_search` 协作分页、`revit_family_inspect`、`revit_federation_audit`、`revit_audit_support_access`、`revit_selection_validate_ids`、`revit_export_mesh_json`、`revit_document_batch` 已开档拒绝、`revit_cad_model_review`、`revit_boq_export`（RFC-4180 计价 CSV）、`ElementIdentityGuard` 真机拦截/放行与全部 13 项新写操作入口预演。
