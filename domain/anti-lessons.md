---
name: anti-lessons
description: "Append-only 负面教材集：记录 revit-auto 实战中“看起来正确、实际不能用”的典型陷阱与识别方法。"
version: "1.0.0"
updated: "2026-12-28"
authority: domain-wins
tags: [anti-lessons, pitfalls, verification, false-green]
---

# Anti-Lessons（负面教材集）

本文件采用 **append-only** 原则，专门记录“错误的长相”——为什么看起来像对的、真相是什么、怎么用机械手段发现它。

分类标签：`MISLEAD`（字面真但误导结论）、`BADDATA`（格式完整但数据失真）、`TRANSIT`（中途状态误当终局）、`MISJUDGE`（局部误推全量）、`EXPIRED`（新旧口径混用）。

---

## [AL-001] 仅看工具名前缀标 `readOnlyHint: true`
- **类型**：`MISLEAD`
- **它看起来像什么**：工具名以 `check_*`、`audit_*`、`analyze_*` 开头，自然以为是只读查询。
- **真相**：部分 Revit 检查命令在默认参数下会复制视图、覆写图元颜色或清理旧标记并 `Transaction.Commit()`。
- **机械发现**：运行 `node tools/qa-static-gates.mjs`，以 `readOnlyHint: true` 集合反查 C# 路由与执行逻辑，检查是否存在未回滚的写入调用。

## [AL-002] 只改 `Material.Color` 导致「真实」三维视图整楼发灰
- **类型**：`BADDATA`
- **它看起来像什么**：着色视图（Shaded）颜色完全正确，代码执行零警告、零报错。
- **真相**：Revit「真实」（Realistic）样式读的是独立的 `AppearanceAsset`，仅改 `Material.Color` 不会同步外观资产；直接改共享资产还会造成其他材质串色。
- **机械发现**：新建/更新材质时显式传 `syncAppearanceAsset: true`，交付前强制同时导查「着色」与「真实」双视角三维图。

## [AL-003] 默认样板钢结构族改名冒充混凝土柱梁
- **类型**：`BADDATA`
- **它看起来像什么**：类型名称写着 `KZ-400x400`、`KL-250x500`，尺寸参数与图纸一致。
- **真相**：底层仍挂在默认 H 型钢/工字钢族模板下，实体截面、工程量和碰撞结果全错。
- **机械发现**：运行 `revit_audit_run`，强制要求 `structuralFamilyMismatchTotalCount === 0`。

## [AL-004] 双线墙提取采用贪心 1-to-1 配对或过窄厚墙上限
- **类型**：`BADDATA`
- **它看起来像什么**：常规内隔墙生成整齐、脚本顺利落模。
- **真相**：长墙边线配对一次后整根被消耗，导致 T 形交接段断墙；壁厚上限卡在 350 mm 会漏掉 380–550 mm 的地下室外墙/剪力墙。
- **机械发现**：改为区间扣减双线配对（优先 100–350 mm，再配 380–550 mm），叠加斜墙（`len >= 600 mm`）与端头净距断缝扫描。

## [AL-005] 墙体一刀切设置 `disallowJoin: true` 或循环原地改端点
- **类型**：`MISJUDGE`
- **它看起来像什么**：事务不再报「无法使图元保持连接」。
- **真相**：所有 L/T 转角留出斜接三角缺口或平行拉缩断缝，远景图看不出，放大后处处透缝。
- **机械发现**：普通实墙保持 `disallowJoin: false` 并采用单次最近正交墙优先吸附；仅幕墙、狭小短封头、碰撞端垛及齐平外皮段设为 `disallowJoin: true`。

## [AL-006] 把部分扫描 / 截断回执或 `0` 警告当成“全楼通过”
- **类型**：`MISLEAD`
- **它看起来像什么**：`hardClashes: 0`、`warnings: []`，绿色通过字样非常完整。
- **真相**：扫描可能触发 `truncated: true`、漏查未加载链接、漏掉未知实体几何，或者只跑了单个局部 `auditScope`。
- **机械发现**：验收必看 `complete === true`、`truncated !== true`、`unknownGeometry` 与 `auditCoverage` 声明范围，且将“已登记穿越”与“真实硬碰撞”分列。

## [AL-007] 超时后直接重发写入计划或盲目重建计划
- **类型**：`TRANSIT`
- **它看起来像什么**：MCP 调用返回超时错误，客户端以为“没执行”。
- **真相**：Revit UI 线程可能刚刚提交完事务，重发会导致构件双倍生成或误删。
- **机械发现**：写入超时后**只允许**调用 `revit_plan_get` 查询原 `planId` 状态（或检查 `partialWriteGate`），绝不自动重发。

## [AL-008] 在 C# 静态字段初始化器里写 Revit 枚举数组字面量
- **类型**：`BADDATA`
- **它看起来像什么**：在本机 Revit 版本上编译与运行完全正常。
- **真相**：编译器生成的 `RuntimeHelpers.InitializeArray` 在共享 `.cctor` 执行；换到枚举成员略有差异的 Revit 版本时，静态构造抛异常会导致**整个插件所有命令一起瘫痪**。
- **机械发现**：`node tools/qa-static-gates.mjs` 自动扫描 `v27/*.cs` 中 `static` 字段的 `BuiltInCategory` / `BuiltInParameter` 数组字面量。
