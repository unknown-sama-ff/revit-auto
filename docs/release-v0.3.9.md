# RevitAuto v0.3.9

## v0.3.9: MEP coordination and batch control

- **Independent preferences and a three-tab dark panel:** Overview, Settings, and Batches. Detailed Coordination and Allow Creating Missing Families can be switched independently. The batch ledger can locate affected elements and provides a guarded, targeted rollback entry.
- **Native coordination executors:** `split_and_reduce_duct_run` created a local bottom-aligned eccentric reduction under a beam in a large underground garage MEP test model, with no headroom loss at the crossing. All 8 registered penetration sleeves were in place after verification. `split_and_offset_mep_run` (local offset) and `connect_duct_terminal_branch` (terminal takeoff and transition) passed offline regression and Revit 2027/2025 Release builds; more live routing cases still need verification.
- **Coordination families and QA:** `RA_Gen_` supports parametric coordination families with native connectors or geometry-only envelopes. A dedicated QA 3D view and a standalone RFI SVG support review without putting the SVG into the model. In the live test, 74 parking-area coordination lights were batch-placed with zero clashes in the checked scope. The lights were not wired into circuits. Coordination families are not certified products.
- **Fail-closed endpoint nudge:** `adjust_mep_curve_endpoint` now distinguishes `element_pinned`, `element_grouped`, `constraint_blocked`, `far_end_drifted`, `target_not_reached`, and `far_connections_changed`. A failure rolls back the edit transaction; pinned elements are never unpinned automatically.

## v0.3.9：机电深化协调与批次管控

- **独立偏好与三标签暗黑面板**：概览、设置、批次。「深化协调」与「允许自创缺失族」可独立开关；批次账本支持定位受影响构件，并提供受控的精准撤回入口。
- **原生深化执行器**：`split_and_reduce_duct_run` 在大型地下车库机电综合测试模型完成局部底平偏心变扁过梁，过梁处净高无损失，8 处已登记穿墙套管全部落位并经复核。`split_and_offset_mep_run`（局部翻弯绕行）与 `connect_duct_terminal_branch`（风口支管与变径）通过离线回归及 Revit 2027/2025 Release 编译，仍需补验更多实景管线工况。
- **协调族与 QA**：`RA_Gen_` 支持带原生连接件的参数化协调族或纯几何包络族；支持专用 QA 三维视图和独立 RFI SVG，SVG 不写入模型。实景批量落位 74 只车位协调灯具，受检范围内 0 碰撞，灯具未连接电路。协调族不等同于认证产品。
- **单端微调细分诊断**：`adjust_mep_curve_endpoint` 新增 `element_pinned`、`element_grouped`、`constraint_blocked`、`far_end_drifted`、`target_not_reached`、`far_connections_changed` 六种错误码；失败则回滚整个编辑事务，不自动解 Pin。

