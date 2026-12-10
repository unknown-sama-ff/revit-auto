# RevitAuto v0.4.0

## v0.4.0: MEP clash review and native drawing first articles

- Batch location now filters out non-model elements before highlighting and changes views natively for a view-only batch. The panel can collapse to a compact readout and expand again.
- Clash review scans an explicit pinned scope, separates registered non-bearing wall crossings, and derives review stations from native solid evidence. Optional MEP categories expand the scan. Reviewed offset or bottom-aligned reduction proposals require independent native approval and rollback gates; missing route, connection or clearance evidence stays on the review list. This is not unattended clash repair.
- Drawing tools read native axes, profiles and face references, propose construction or fabrication views with adaptive scale and title-block margin deduction, and audit measured sheet and annotation bounds. In a live garage coordination model, both native QA first articles passed layout audit with 0 out-of-frame items and 0 overlaps: a local construction plan + section first article, and a three-view fabrication first article with native dimension readback (`1,200 × 2,000 × 300 mm`), reference general tolerance (`GB/T 1804-2000, class m`), and technical notes. The local construction first article is not claimed as a full-floor construction drawing set or formal shop sign-off.
- A back-bottom datum supports generating separate surface wall-mount coordination families (0 mm wall intrusion). In live testing, 10 panel cabinets and 3 hydrant cabinets passed per-element clash and warning gates (0 warnings, 0 hard clashes), while 2 pipe-clashing hydrant cabinets rolled back independently and points lacking a unique host face or orientation evidence remained on the review list.

## v0.4.0：机电碰撞审查与原生出图首件

- 批次定位先过滤非模型构件，纯视图批次改为原生切换视图。定位后可收起为迷你看板，也可一键展开。
- 碰撞审查在锁定范围内扫描，区分已登记的非承重墙穿越，按原生实体证据推导冲突站距，并支持显式扩展机电类别。局部翻弯或底平变截面仍须单独通过原生审批、回读与回滚门禁；缺走廊、连接或净高证据的留表，不自动修复。
- 出图工具读取原生主轴、截面与面引用，支持施工图与加工图双模式视图规划（自动扣除右侧标题栏净绘图区与自适应比例），按实测边界审查图框与标注。车库综合测试模型实景验证通过两类原生 QA 首件（均 0 越界、0 重叠）：局部施工平面+剖面首件，以及含原生尺寸回读（`1,200 × 2,000 × 300 mm`）、通用公差参考（`GB/T 1804-2000, class m`）与技术要求注释的加工三视图首件。局部首件不等同于全区施工总图或正式加工签审。
- 支持以背面底边为基准生成独立 0 mm 贴墙明装协调族。实景逐件过闸落位 10 个配电箱与 3 个消火栓箱协调包络（0 警告、0 硬碰撞）；2 个与既有管道实撞的消火栓箱已独立回滚，缺唯一宿主面或方向证据的点位继续留表。

