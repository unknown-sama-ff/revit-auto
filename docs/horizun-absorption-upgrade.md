# Horizun 借鉴吸收升级记录（revit-auto 全面增强）

本文记录 `revit-auto` 对标开源项目 [HorizunGroup/horizun-revit-mcp](https://github.com/HorizunGroup/horizun-revit-mcp)（Apache-2.0）并结合本仓架构特性进行的全面查漏补缺与原创落地实现。所有能力均为本仓原生实现，保持原有预演审批、单次提交、原生回读与禁止自动保存/重启 Revit 的安全红线。

## 1. 元素级 `UniqueId` 身份守卫与单位防呆

- **C# 规则与原生集成**：`v27/ElementIdentityGuardRules.cs`、`v27/ElementIdentityGuardService.cs`、`v27/UnitSanityRules.cs`，已接入 `v27/ModelExecutor.cs` 与 `mcp/workflows.mjs`。
- **能力要点**：
  - 任意写操作均可选携带 `identity` 映射表或 `expectedUniqueId` / `expectedUniqueIds` / `expectedCategory` / `expectedType`，在 `Validate` 与 `Execute` 前置核验通过后自动剥离，不影响原有严格参数校验；
  - 工作共享模型（`doc.IsWorkshared == true`）下执行删除或仅按类别/类型标识时，强制要求显式 `UniqueId`，防止「与中心同步」导致 `ElementId` 重编号误删/误改；
  - `UnitSanityRules` 在 `set_parameter` 写入 Double 参数时检测建筑量级单位混淆（如误将 `3000 mm` 填成 `3000 m`），拦截并返回建议单位，仅在显式 `allowExtremeValue: true` 时放行。

## 2. 协作式预算（Cooperative Budget）+ 诚实部分账本 + 队列锁 `NeverStartedProof`

- **C# 与交付闸门集成**：`v27/CooperativeBudgetRules.cs`、`v27/NeverStartedProofRules.cs`，已接入 `v27/RevitQueryService.cs`（`revit_search`）、`v27/Infrastructure.cs`、`mcp/delivery-readiness.mjs`。
- **能力要点**：
  - `revit_search` 支持可选 `cooperative: { uiBudgetMs, maxUnits, cursor, documentIdentity, expectedRevision }`，按确定性 `ElementId` 顺序分段扫描并在预算/数量上限或客户端断开时优雅停止，返回 `partial`、`coverageComplete`、`measuredAccount: { measured, notMeasured, readingRule }`、`nextCursor`；
  - `revit_delivery_readiness` 强制拦截任何 `partial === true` 或 `coverageComplete === false` 的回执，杜绝把未查完的结果误判为通过；
  - `Infrastructure.cs` 中凡在 `queueGate` 锁下未进入 UI 线程即被拒绝/过期/排空的请求，均携带结构化布尔证明 `neverStarted: true, provenUnderQueueLock: true, executionState: "not_started"`。

## 3. 跨会话失败记忆与隔离闸门 + 部分写入锁 + 显式假设披露

- **Node 模块**：`mcp/repair-memory.mjs`、`mcp/assumptions.mjs`，注册工具 `revit_repair_memory`（`admin` 组）。
- **能力要点**：
  - `revit_repair_memory` 为宿主常驻工具（无需连接 Revit），支持 `list` / `advice` / `observe` / `remedy` / `quarantine` / `release`；
  - 自动对路径/GUID/Token 脱敏，调用指纹 `computeCallFingerprint` 仅对工具名与参数结构哈希，绝不存储原始敏感参数值；
  - `QuarantineGate` 在每次工具调用前置零开销（基于 `mtimeMs`/`size` 缓存）拦截已隔离的高危失败形状；
  - `PartialWriteGate` 在写入中途失败且未确认回滚时自动锁定后续新写入，直至重读上下文/变更或回滚；
  - `mcp/assumptions.mjs` 统一标准化 `hasAssumptions: true, assumptions: [{ flag: "ASSUMPTION", what, why, override }]`。

## 4. 现代 MCP 协议补齐：`Prompts` + `Progress` + `MCP Apps` + `ParentLifetime` + `StaleServer`

- **Node 模块**：`mcp/mcp-prompts.mjs`、`mcp/impact-preview-app.mjs`、`mcp/parent-lifetime.mjs`。
- **能力要点**：
  - 注册 5 个标准 MCP Prompts：`health-first-safe-start`、`cad-to-bim-kickoff`、`mep-coordination-review`、`pre-delivery-audit`、`batch-document-audit`；
  - 注册 MCP App 交互式影响预览资源 `ui://revit-auto/impact-preview`（`text/html;profile=mcp-app`），并在 `revit_plan_create` 返回中附带 `impactPreview` 结构，支持勾选排除后重新预演（绝不复用旧 `planId`）；
  - 长耗时工具调用自动响应 `progressToken` 发送 `notifications/progress` 心跳；
  - 启动时注册 `ParentLifetime` 防客户端崩溃残留僵尸进程；`revit_bridge_health` 自动检测 `staleServer`（运行中 MCP 版本、磁盘 `package.json` 版本与已加载 Revit 插件版本漂移）。

## 5. 闭档批量处理 + 8 项高价值几何/出图原生操作

- **闭档批处理**：`v27/DocumentBatchRules.cs`、`v27/DocumentBatchService.cs`，注册工具 `revit_document_batch`（`audit` 组），支持 1–100 个本地闭档 `.rvt` 只读批检（工作共享默认 `detach: true` 并附假设声明，拒绝已打开文档，始终 `Close(false)` 不落盘）。
- **7 项新增原生写入操作 + 1 项三角网导出**（`v27/HorizunInspiredOpsRules.cs`、`v27/HorizunInspiredOpsService.cs`）：
  - `set_wall_curve`（支持 `releaseEndJoins: true` 先解连改曲线再恢复并回读端漂移）；
  - `repair_sheet_viewports_outside`（基于标题栏外框最小位移拉回出框视口，严格校验零新增重叠与零重叠扩大）；
  - `copy_view_graphics`（跨视图复制过滤器/类别/图元图形覆盖）；
  - `rectangularize_walls`（近似正交墙体微小斜角纠偏）；
  - `split_by_level`（按标高切分跨层墙）；
  - `split_floor_loops`（拆分多环楼板）；
  - `embed_floors_in_toposolid`（楼板嵌切地形）；
  - `revit_export_mesh_json`（导出米制三角网 JSON，带 `elementId`/`uniqueId`/类别溯源，支持父子共面去重规则）。

## 6. 自描述样板清单（Template Kit）与本地企业策略（Enterprise Policy）

- **Template Kit**：`mcp/template-kit.mjs`，注册工具 `revit_template_kit`（`architecture` 组），支持离线 `build_from_catalog` / `validate` / `load` / `find`（支持 0.5 mm 容差名义尺寸匹配与 `existing_first`/`existing_only`/`allow_create` 策略）。
- **Enterprise Policy**：`mcp/enterprise-policy.mjs`、`scripts/apply-enterprise-policy.ps1`、`examples/enterprise-policy.example.json`，支持本地可审计策略 JSON（`permissionProfile`、`mcpPaused`、`forceReadOnlyOnWorkshared`、`requireUniqueIdOnDelete`、`allowedTools`、`deniedTools`、`toolProfile`）。


---

## 7. 全量 Pro 级能力闭环扩展（Phase 2）

在第一批底座吸收基础上，进一步完成对 Horizun Pro 及行业开放标准的全量原生开发与闭环验证（MCP 工具总量扩展至 164 个，全部纳入 11 组 `tool-profiles` 与字节预算管控）：

- **已有 `.rfa` 族无损编辑与重载**：
  - `v27/FamilyEditRules.cs`、`v27/FamilyEditService.cs`
  - 只读 `revit_family_inspect`（读取族内部参数、公式、类型参数表、子类别后立即无修改关闭）+ 写入计划操作 `edit_family_and_reload`（新增类型、增改参数/公式、安全 `IFamilyLoadOptions` 重载回项目）。
- **合模协调三件套（BCF + 跨文档复制 + 联邦合模 & 支撑/无障碍审计）**：
  - `mcp/bcf-exchange.mjs`：复用仓内 `fflate` + `fast-xml-parser` 完整实现 buildingSMART **BCF 2.1 / 3.0** `.bcf/.bcfzip` 读写及碰撞一键导出（`revit_bcf_exchange`）；
  - `v27/FederationAndCoordRules.cs`、`v27/FederationAndCoordService.cs`：跨链接复制构件 `copy_elements_from_link`（保留真实链接变换矩阵）、联邦合模对齐审计 `revit_federation_audit`（基点/测量点/真北/标高/轴网偏差）、结构支撑与无障碍规范审计 `revit_audit_support_access`（无支座梁端、无楼板房间、门净宽检查）。
- **IFC 一键交付闭环 & IFC 转原生 BIM 规划**：
  - `mcp/ifc-delivery-and-bim.mjs`：复用仓内 `ifc-step-syntax.mjs` / `ifc-step-reader.mjs` / `ifc-ids-validator.mjs` 实现 `revit_deliver_ifc`（Pset/InventoryCode 覆盖 + 地理坐标 + IDS 一站式验收）与 `revit_ifc_to_bim_plan`（全 `IFCLOCALPLACEMENT` 链式坐标合成提取墙/柱/梁/板/门窗毫米候选模型）。
- **机电卫浴末端接管 & 结构配筋规划与审计**：
  - `mcp/mep-fixture-connect.mjs`（`revit_mep_fixture_connect_plan`：支持存水弯落差、重力排水坡度与净高/倒坡预警）；
  - `mcp/rebar-planner.mjs`（`revit_rebar_plan`：梁柱配筋率/净距/估算用钢量与 `create_rebar_set`/`stirrup` 候选计划）+ `v27/RebarAuditService.cs`（`revit_rebar_audit`：原生保护层/净距/缺失宿主审计）。
- **点云逆向转 BIM（原生采样 + RANSAC 拟合）**：
  - `v27/PointCloudReadService.cs`（`revit_point_cloud_sample`：调用 Revit 原生 `PointCloudInstance.GetPoints` 按包围盒安全采样毫米坐标）；
  - `mcp/point-cloud-bim.mjs`（`revit_point_cloud_plan`：支持 `.ply/.xyz/.pts/.las` 与原生采样点，确定性体素降采样 + RANSAC 平面/圆柱拟合识别楼板、墙面与管道并输出 RMSE 置信度）。
- **Horizun 剩余高价值宝石全吸收**：
  - `mcp/landxml-and-schedule.mjs`：`revit_landxml_toposolid_plan`（LandXML TIN 表面转凸包边界 + `create_toposolid`）、`revit_schedule_4d_link`（MS Project MSPDI XML / CSV 4D 进度关联）、`revit_budget_compare`（BOQ 与预算偏差对账，拒收 partial BOQ）；
  - `v27/WorksharedAndValidateRules.cs`、`v27/WorksharedAndValidateService.cs`：`revit_selection_validate_ids`（防调包 `holderUniqueId` 铁律）、`revit_workshared_relinquish`（安全释放本用户借用）、以及 `grade_toposolid_around_floors` / `copy_slab_elevations` / `ungroup_and_mark` / `regroup_by_param`；
  - `mcp/parent-lifetime.mjs` 新增 `inspectWerCrashDumps`（检测 `%LOCALAPPDATA%\CrashDumps\Revit.exe*.dmp`），`mcp/compact-response.mjs` 新增可选只读紧凑输出模式（`REVIT_AUTO_COMPACT_RESPONSE=1`）。
