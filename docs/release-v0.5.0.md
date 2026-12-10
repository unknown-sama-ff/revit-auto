# RevitAuto v0.5.0

## 中文
- 在现有深化协调开关下，增加带原图依据与前后值的 RFI 记录、原生过闸的交叉走廊桥接、矩形风管自适应接驳及同宿主贴墙避让。
- 支持工程施工平面自动分幅、搭接索引和批量标记位置规划；加工详图规格、接口和材料摘要只采用原生证据。
- 仅声明完成的实测；模型协调成果不是签发施工图，也不代表加工批准。无可信受端或设计依据、结构条件不明的点应留待终审。

- 分系统预设覆盖风管、水管、桥架的原生管件及风管/水管附件，并读回校验投影表面与剖切面的实心填充。

## English
- The existing Detailed Coordination preference now gates RFI-backed crossing routes, adaptive rectangular duct junctions, and bounded wall-face placement.
- Engineering drawing tools plan sheet tiling, match references and native tag positions. Fabrication summaries read native dimensions, connectors and materials without inventing unverified data.
- Keep missing design and structural evidence on review hold. A native coordination model or drawing layout check is not a construction or fabrication approval.
- Service coloring covers duct, pipe and cable-tray fittings and duct/pipe accessories. The preset applies solid drafting fills to both projected and cut surfaces and verifies native readback.


## Live validation / 实测边界
- Two previously blocked hydrant cabinets each moved 100 mm on the original wall face. Both passed the native warning and clash checks. The coordinated test area now has five such cabinet instances.
- A representative three-way rectangular duct junction and its coordinated tray crossing were retained after native reciprocal connection, warning, clash and headroom checks. Two DN65 side-feed hydrant branches were also connected and read back. Earlier failing trials rolled back. No automatic save or linked-model edits.
- The tray sleeve capability is available for correctly registered non-bearing wall crossings, not an authorization to cut a link. A tested tray route was not installed because an upstream corridor was narrower in height than the tray. Gravity routes without a verified receiving end, and exit signs without a verified type/host, remain on the review list.
- 三路矩形风管与交叉弱电桥架已通过原生连通、警告、碰撞和净高检查并保留；两处 DN65 消火栓侧进水也已原生接通。未自动保存或改动链接。缺受端的排水、缺墙面或族依据的疏散标志，以及无净空或拓扑证据的端口仍留表。
