---
name: delivery-boq-ifc-qa
description: "交付前 5 维自主全楼核对、防漏建四层门禁、BOQ 洞口面积体检及离线 IFC4/IDS/PDF 质检收口 SOP。"
version: "1.0.0"
updated: "2026-12-28"
authority: domain-wins
tags: [delivery, qa, boq, ifc, ids, pdf, completeness]
---

# 交付前 5 维核对与质检收口 SOP

凡从 CAD 图纸转模的任务，在汇报完成前必须自主执行完 5 维核对并修复所发现问题，绝不凭远景图或单次脚本成功直接交付。

## 1. 五维强制核对清单

1. **2D 平面拓扑（XY）**：轴网原点零错位；逐层排查双线墙未覆盖段、斜墙、端头断缝、内凹入口门廊、楼板真实退台轮廓与挑空/井道开洞；门窗同向匹配零重叠；基础位于底板包络内。
2. **3D 竖向标高与构造（Z）**：层高与墙顶绑定无通缝；屋面机房、女儿墙/栏杆全段一致、天窗井（高窗+顶板+底洞）、风井防雨盖齐备；跨层楼梯 3D 路径完整、零穿顶、梯下墙已降高；立面独立柱墩、雨篷、室外地坪与踏步到位。
3. **材质、族类型与外观**：`structuralFamilyMismatchTotalCount === 0`；`exteriorInteriorPartitionWalls === 0`；防火卷帘/百叶/玻璃幕墙严格分流；`syncAppearanceAsset: true` 已生效且无纯黑或发灰串色。
4. **原生审计、碰撞与多视角实图**：
   - 运行 `revit_audit_run`（`auditScope: "full"`）并确认核心零缺陷与 `coverageComplete`；
   - 构件密集交错区跑 `revit_collision_check`；**禁止口头把任何未核实告警归为“误报”放行**；
   - 用 `revit_visual_qa_bundle` 导出三维轴测（着色+真实）、四向立面与复杂节点近景，必要时以 `revit_visual_repair_plan` 生成受控修复计划闭环。
5. **完整性、工程量与交付回执**：
   - 运行 `revit_cad_completeness_diff` 分别记录匹配、漏建、重复、规格不符与图纸存疑项；
   - 涉及机电范围时跑 `revit_mep_disconnects` / `revit_electrical_audit`；
   - 清理临时辅助构件后向用户报告 5 维结论、修复清单、剩余假设与当前 `documentRevision`，提示手动 `Ctrl + S`（**绝不自动保存**）。

## 2. BOQ 与离线交付质检
- **BOQ 口径**：保留原 `areaM2` 不重定义，国标门窗洞口面积看 `openingAreaM2` 与 `openingAreaSource`；导出通过 `revit_boq_export`（含工作表与 `BOQ体检`）。无宿主洞口或零工程量构件在 `fast` 告警、在 `precision` 阻断正式签发。
- **成套出图**：`revit_sheet_set_plan` + `revit_sheet_set_export`；矢量 PDF 用 `revit_pdf_qa` 筛查空白/重叠/越界/字体（栅格页或未支持编码不得判 `clean`）。
- **IFC4 / IDS**：`revit_ifc_inspect` 检查构件码覆盖与冲突，`revit_ifc_validate_ids` 按 buildingSMART IDS 1.0 核验（未知单位或部分语义保持 `partial`）。
- **汇总门禁**：将同 `scopeDigest` 与同 `revision` 的原始 SHA-256 回执喂给 `revit_delivery_readiness`。报告中**分开标注**「本地提交 / 离线验证 / Revit 实机验收」三种状态。
