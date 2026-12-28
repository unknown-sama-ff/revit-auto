---
name: roof-parapet-railing-and-stairs
description: "屋面层构筑物、露台栏杆 vs 女儿墙全段核对、斜切轮廓墙、跨层楼梯 3D 路径及真实材质外观隔离 SOP。"
version: "1.0.0"
updated: "2026-12-28"
authority: domain-wins
tags: [roof, parapet, railing, stairs, material, realistic-view]
---

# 屋面、栏杆、楼梯与材质外观 SOP

## 1. 露台栏杆 vs 实心女儿墙全段核对
- 建模与精修任何裙房露台、屋面、退台平台前，必须交叉核对**四向 CAD 立面图**与**楼层平面图**：
  - 标注为连续「混凝土翻边 + 金属栏杆」的临空段，必须**全跨一致**采用低矮反坎 + `create_railing`，拉齐顶标高，严禁只改半段遗留 1200 mm 实墙。
  - 标注为「女儿墙压顶 / 铝单板压顶」的退台屋面或设备屋面保持实心女儿墙，严禁擅自改为透空栏杆。
- 墙/反坎与保温屋顶重叠处执行确定性幂等 `join_geometry(action: "ensure_first_cuts")`，确保墙切屋顶消除 Z-fighting（`unjoinedWallRoofOverlapTotalCount === 0`）。

## 2. 屋面层（RF）全量构筑物
- 屋面机房、电梯机房、消防机房、采光天窗高窗带及全部出屋面风井/管井均须按精确双线轮廓还原：
  - 天窗高窗带配顶板并在屋面板顶面切出底洞；
  - 全部风井/管井封盖防雨顶板（`uncappedRooftopEnclosures === 0`）；
  - 严禁把室内薄砌块/石膏隔墙误用于屋面风井或外立面栏板（`exteriorInteriorPartitionWalls === 0`）。
- 对连续斜切/折线/退阶形外墙与室外梯护墙，使用 `create_wall` 的 `profile` 竖向多边形模式一次成形，严禁方块阶梯近似。

## 3. 跨层楼梯 3D 路径与净空联动
- 实测每个楼梯间的真实梯段净宽、踏步深、梯井距与平台边界，且核对踏步深满足选定 Revit 类型的最小深度。
- 先将各层 `上/下` 箭头与中间平台标高串成完整 3D 路径后再建梯，严禁在无上层覆盖的屋面层多建梯段（`stairsOrRailingsExceedingRoof === 0`）。
- 同步在楼板/屋顶切出净空洞口，并将梯下墙顶标高下调至梯板底以下。
- 护栏 `topRailTransitions: "simple"` 若仍报扶栏不连续，先以独立复制类型在单个实例试验 `gooseneck`，按原生警告与几何回读决定是否推广。

## 4. 原子替换与真实材质外观隔离
- 拆旧墙、建新墙/异形墙并重宿主门窗必须放进**同一原子计划**（`delete_element` + `create_wall` + `create_family_instance` 配 `@新墙id`），严禁拆成先删后建两批。
- 自定义材质与构造层更新必须传 `syncAppearanceAsset: true`（原生层自动脱离共享外观资产防止串色）。
- 外露结构柱与框梁按宿主立面色带执行 `paint_face` 涂刷（`exposedFacadeColumnTotalCount === 0`）；`FamilyInstance` 梁需先 `join_geometry` 再 `paint_face`。
- 分页查询构件（`revit_search`）须按 `offset` 循环直至 `hasMore === false`，严禁只取前 200 条。
- 交付前同时导查「着色（Shaded）」与「真实（Realistic）」两种三维视图。
