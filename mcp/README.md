# RevitAuto MCP v0.4.0

主使用说明见 `../README-2027.md`。v0.3.5 保留旧版 WorkPlaneBased 灯具的显式 legacyPoint 点位语义，并扩展房间照明场景的开关、回路、导线、图纸和明细表预览。

- revit-custom.mjs：MCP 官方 SDK stdio 服务，受控工具集合，无任意代码执行。
- bridge.mjs：localhost 认证、版本预检查、期限、取消和 UTF-8 分块响应。
- acceptance-run.mjs / acceptance-archive.mjs：`init <taskId>` 仅初始化 run；`audit <runId>` 仅离线检查已提交标准写入归档的 JSON、会话/计划/单次动作绑定、摘要及 PNG 文件头。发现不一致退出码为 1，不连接 Revit、不更改证据或验收状态；只读/未完成/失败回滚 run 不属于此检查配置。详见 `../docs/development-flow.md`。
- acceptance-evidence.mjs：标准写入阶段 JSON 的共享生产函数，也从 acceptance-run.mjs 导出。固定原生预览 payload 摘要、manifest/plan、confirmation/attempt、documentBefore、确认计数及 PNG bytes 字段；只生成数据，不读写文件、连接 Revit、授予批准、取得独占锁或升级验收。调用方仍先持久化 wx attempt 再按原协议单次提交；历史错误不自动修复。详见 `../docs/acceptance-evidence.md`。
- workflows.mjs：照明、建筑、泵房的确定性计划生成器。
- 房间创建回读：`create_room` 需要实际加载 `room-creation-readback`；预览披露原生 level/UV/Z 语义，执行与事务提交前后核对名称/编号、标高/XYZ、正面积和有界 Finish 边界采样证据，失败进入现有回滚路径。代码及隔离编译已验证，具体构建尚未注册/实机验收，见 `../docs/architecture-room-readback.md`。
- 标记引线修正：create_tag显式leader必须为布尔值，并实际加载tag-leader-readback后才派发预览。RoomTag应用该值，RoomTag/IndependentTag按标记/视图/引线在创建及事务提交前后回读；未提供leader保持既有行为。合批构建已注册/实载，显式引线设置仍未完成真实写入验收。
- 同批标记关联修正：所有create_tag预览需实载tag-target-readback；回读唯一原生本地目标、类型、视图和非孤立状态，并在通用参数写入后及提交前后复核。既有inspect提供tagCreation快照，暂不支持的标记明确返回supported=false。代码编译与实机/持久化/视觉验收分开记录，见docs/architecture-room-readback.md和队列。
- 既有RoomTag读取子范围已在run01a18617-e81e-726c-98c4-c8656aab9790通过；所查灯具/配电设备标签类别无样本，IndependentTag和新建标记/引线设置不因此通过。无需重复加载。
- 标记2296196的显式引线true及56项声明范围已保存/重开验证；后续tagPosition原生查询已明确区分TagHeadPosition、通用LocationPoint和HasLeader，并证实头坐标精确匹配原计划。字段未知不替换为坐标或false，远端PNG和端点限制保持。
- 2026-10-30直接TagHeadPosition已实机证明2296196的头坐标与原计划精确一致，只解除该证据疑点；端点及整图PNG未认证。后续标记/尺寸输入修复共用annotation-input-contracts能力：拒绝未知字段、无效可选类型ID及非数组/空白/重复尺寸引用，不静默忽略或自动更正。该新批次Node和DLL都变化，加载时须一次Revit重启＋MCP重载。
- mep-readonly.mjs：泵房审计、碰撞和净距筛查的统一只读工作流适配器；只返回证据，不创建计划。
- diagnostics-query.mjs：把旧版分散查询脚本统一为受控搜索和元素检查入口。每个原生search/inspect绑定本次identity/revision，并要求当前插件的readonly-query-pins能力；内外显式revision都生效，完整文档状态变化或取消立即丢弃结果。严格参数拒绝复用有界拼写提示，不纠正后执行。该Node修正已通过定向/SDK模拟测试，未冒充新增实机验收。
- diagnostic-results.mjs：`diagnostics.query`可选responseMode=summary保留有界只读快照，`diagnostics.result`在同一MCP进程中按页读取。句柄绑定文档状态/插件构建并过期拒绝，不重跑搜索，不补原查询未返回的数据；默认full输出保持，使用与限制见 `../docs/runtime-diagnostics.md`。
- family-text.mjs：现有 `revit_workflow_run` 的 `families.text_notes` 只读工作流，绑定已打开图框族的identity/revision、实际名称及可选精确标题；已知空名必须有标题并加载 `family-text-known-empty-owner`。原生限定100/110条、限量和7类拒绝已通过，当前聊天旧MCP入口待重连；不打开/加载/修改族，集合截断和未知包围盒仍如实保留，详见 `../docs/family-text-readonly.md`。
- document-version-diff.mjs：只读、完整且限量的 Revit 文档版本差异查询，必须绑定当前 document identity/revision 与显式基线 VersionGUID；不读取元素属性、不创建计划或保存。非工作共享模型不提供删除 ID；ID 差异不能证明属性变化因果。基础只读验收已通过，实测记录见 `../acceptance/runs/01a15996-ee18-7e44-8eb5-b784948d1731/`。
- element-dependencies.mjs：独立只读工具 `revit_element_dependencies`，读取有界原生逻辑依赖和 Family 类型成员，保持 inspect schema；严格请求并绑定 identity/revision，未知与已知空分开，每列表最多 4096 ID、请求总 16384 ID、完整响应 2 MiB，超限拒绝不截断。`bounded-element-dependencies` 已实际加载，保存范围及原生逻辑关系两轮核验通过；新类型与附加元素关联已证实，附加元素用途仍 unresolved，不能据此认证无害或完整副作用。
- stair-connections.mjs：新增只读工具 `revit_stairs_connections`，按当前identity/revision与单个stairId读取原生梯段/平台连接及端点类型。固定最多1000组件/4000连接记录/2MiB响应，未知与已知空分开，原始重复/域外/异常记录保留；互认要求两端独立枚举相同关系，不假设记录的存储方向。需要新版DLL能力 `native-stair-connections`，当前仅代码/测试/隔离编译完成，尚未注册加载或实机验收；不创建楼梯、计划、写入、保存或自动重启，不认证整楼梯物理或工程合规。
- element-storage-audit.mjs：独立只读工具 `revit_element_storage_schemas`，读取显式元素已附着的 Extensible Storage schema GUID、解析出的名称/vendor/application/access 与字段类型定义；不读取 Entity 值。绑定 document identity/revision，保留未加载、拒绝访问等未知状态，最多 20 个元素、128 个 schema、512 个字段和 2 MiB 响应；旧插件缺少 `element-storage-schema-audit` 时在原生调用前拒绝。Revit 2027.3 隔离编译、CheckOnly 与契约测试通过；批准构建已注册并实载（MVID `19f843ef-acb0-4fbf-b26d-9ab7ca8043a2`）。楼板 run 中两个 unresolved 系统元素的实载只读查询均完整返回零个附着 schema；这不能证明事务因果或副作用无害，证据见 `../acceptance/runs/01a153b3-fb18-70f1-bf75-bdad34622afe/storage-schema-audit.json`。
- registered-planning.mjs：照明、建筑和电气普通工作流共用的文档/revision 预检及预览复核。
- family-load.mjs：白名单族目录哈希及项目状态绑定，目录后/预览后复核路径和保存状态；异常仅取消已知计划一次并保留主错误，不加载或自动保存。
- electrical-wire.mjs：受控导线替换与开关控制编号；核对旧导线所属视图、开关原值并分批完整检查。详见 `../docs/electrical-wire.md`。
- electrical-circuit.mjs：受控回路成员、开关、配电箱、负荷名称和配电系统适配；分批核对原生范围与已有回路关系。详见 `../docs/electrical-circuit.md`。
- electrical-sheet.mjs：限定既有图纸编号/名称与平面视图名称/比例；drawing-placement.mjs 支持既有视口/表实例移动。AL1 已右移一次并保存于 X=398.5/Y=568 mm，119 项电气快照不变；原生回读、PNG 左侧签字栏重叠消除及保存后重开范围核验通过，禁止重复移动，整体出图验收仍未完成。详见 ../docs/electrical-sheet.md。
- titleblock-change.mjs：单操作图框类型更换，明确实例/图纸/已激活目标类型，披露原生替代实例和依赖；能力已实载，恢复保存范围读回核验通过，独立更换/回滚/保存验收待完成。
- architecture-rules.mjs：结构柱显式既有类型或匹配此前专用复制、底层/顶层/偏移和 XY；轴网显式名称及水平直线，原生几何读回；实机验收待完成。
- architecture-type-copy.mjs：建筑主体/门窗工作流的专用 duplicate_architecture_type，三类既有源、精确新名和两个原生参数 ID/名称/毫米值。源保护覆盖 numeric ID 和原生 family/type 别名；复制门窗核验有限三维位置及相对初始角度的规范化旋转差。建筑复制构建已获具体批准并单次注册实载；随后柱类型复制已获批准单次提交，无实例放置，手动保存及关闭重开的已读范围核验通过。额外元素仍 unresolved，`typeCopyExecutionAccepted=false`，完整副作用、放置及回滚验收待完成。
- view-export.mjs：只读批量高清 PNG，绑定 identity/revision，默认 4096 像素/300 DPI，读取实际文件尺寸；能力已实载，两张图纸的原生 PNG 导出受限场景已核验，版面仍待修复。以上输入和边界见 ../docs/drawing-architecture-parity.md。
- sheet-layout.mjs：只读图纸版面诊断，读取图框、视口内容/标签、普通/配电盘表，以及 TextNote 和 IndependentTag 注释边界；未知几何、集合缺失、跨集合重复 ID 或文档上下文漂移均失败关闭。标题栏只参与越界检查，正面积候选和 PNG 目视验收仍需独立判断。
- sheet-layout-acceptance.mjs：图纸诊断实机只读验收器，固定项目路径、插件 MVID、类别完整 ID 范围和 `diagnoseSheetLayout` 结果；允许重开后的 native identity 变化，禁止计划、确认、保存和生命周期调用。当前实机证据覆盖 `AI-E102-REUSE` 与 `E101`，并保留 `wholeSheetLayoutAccepted=false`。
- drawing-placement.mjs：既有图纸放置移动与单独 `move_viewport_label` 预检。标签操作只接受明确 viewport/sheet/view、未旋转视口、有限标签偏移和可选引线长度；需要 `viewport-label-offset` 能力，提交前后保持视口内容框和图纸关系不变。该能力已完成源码、隔离编译和契约测试，尚未注册或实机验收。
- parameter-import.mjs：表格导入的 explicit/ask/assisted 专用入口；ask 不读来源，候选披露假设，预览后复核 pending 计划及文档状态。
- imports.mjs：受限 CSV/TSV/XLSX/JSON 导入及图纸/图片候选适配器。
- autodesk-read-proxy.mjs：可选官方查询保护代理，默认不接通，需真实 Autodesk 配置。
- health.mjs / runtime-diagnostics.mjs：统一只读运行时诊断，分别报告插件/MCP/文档/族范围及期望与实际值；默认简短JSON，`--evidence`保存完整本地观测。新SDK观测不冒充当前聊天连接已刷新，不执行修复或模型动作，详见 `../docs/runtime-diagnostics.md`。acceptance.mjs保留既有预览/取消验收用途。
- readonly-batch.mjs：把同一插件 MVID、Revit PID、文档 identity/revision 下的显式只读 scope 合并为一个 baseline；每项能力保留独立结果，禁止 workflow/plan/commit/save/restart/lifecycle 写入入口，批次结束复核宿主和文档未漂移。
- tests：SDK、协议、导入与安全回归；不替代实机业务测试。

配置模板是示例。安装脚本合并 Claude/Codex 原配置；桥接凭据留在私有 runtime/bridge.json 中。工具实际使用下划线名称，逻辑 API 内部仍保留点号名称。泵房只读能力可通过统一 `revit.workflow.run` 调用：`pump_room.audit`、`pump_room.collision`、`pump_room.clearance`。

修改前保留预览，由用户在聊天中批准；plan_confirm 和 import_commit 直接执行该计划，没有 Revit 二次确认或额外确认布尔值。后端无法读取聊天授权，须由可信助手/客户端核实。

2026-10-10：恢复版 DLL 已加载 `controlled-titleblock-change`、`controlled-structural-columns`、`explicit-grid-geometry` 和 `batch-view-image-export`；保存后重开核验通过，134 项完整原生范围和 29 项柱/轴网范围一致，私有证据见 `runtime/parity-postregistration-reopen-verified-1791626912602.json`。这些范围核验不代表四项分支已完成独立写入或导出验收。

2026-10-10：原生只读批量导出 `AI-E102-REUSE`（4096×2893）和 `E101`（4096×2896），请求 300 DPI；唯一 PNG 映射、完整解码和非空内容核验通过。导出前后 134 项完整范围、29 项柱/轴网范围、identity/revision/isModified 与 RVT 文件摘要一致，递归规范化只将 -0 转为 0，保留全部字段和顺序。AL1 已避开左侧签字栏，但右侧 notes/legend 仍重叠；E101 的 AI-ARCH 轴网名称侵入标题栏。`wholeSheetLayoutAccepted=false`，仅认证这两张 PNG 的受限导出场景，图框和整图布局尚未验收。私有证据为 `runtime/parity-batch-export-1791628307673.json` 和 `runtime/parity-batch-export-visual-1791628445571.json`。

2026-10-13：图纸诊断新版构建已实载并完成两张图纸的只读验收。`AI-E102-REUSE`（2296031）与 `E101`（1042869）均为 complete=true、unknown geometry=0、intersection candidates=0；E102 越界=0，E101 越界=1。revision=0、isModified=false、isReadOnly=false，类别范围和完整 context 前后稳定；本次没有计划、确认、保存或生命周期调用。证据为 `acceptance/sheet-layout-AI-E102-REUSE-20261013.json.verified.json` 和 `acceptance/sheet-layout-E101-20261013.json.verified.json`。整图 PNG 视觉状态仍 `wholeSheetLayoutAccepted=false`。

后续建筑类型复制构建在常规事务 `Commit` 前和 `Commit` 后、事务组仍可回滚且尚未 `Assimilate` 时核验建筑复制/放置结果。完整成功执行回执及未来 `plan.get` 的 UTF-8 响应含事件预算和换行须适配 16 MiB 桥接上限，超限在事务组结束前拒绝并回滚；实际原生事件保留到 `Assimilate` 后捕获。该容量保护不覆盖 `StairsEditScope` 或失败回执。CoreTests 222/222 通过；此构建已注册并实载，保存重开的已读范围核验通过，未完成复制模型实机验收。

此前建筑复制构建阶段 MCP 全量 694/694 通过，失败、跳过、取消均为 0；`tests/RegistrationSwitchTests.ps1` 的 10/10 组临时注册夹具通过。建筑类型复制 DLL 的 CheckOnly 通过，测试时尚未注册；随后用户具体批准，单次 Confirm 成功，当时注册回执为 `REGISTERED_MANUAL_RESTART_PENDING`。仅切换当前用户 2027 清单 Assembly，备份、桥接及 ACL、2025/客户端配置和模型基线核验一致，注册回执的独立审查全部通过；没有模型写入、自动保存或自动重启。

用户手动重启后，`mcp/verify-parity-reopen.mjs` 只读探针已验证新模块与 architecture-type-copy 能力实载、新会话 identity/revision=0/isModified=false，134 项完整范围、29 项柱/轴网范围、236 个实例与 24 个类型集合及完整 schema 两轮核验通过；RVT、请求、基线、DLL 和清单摘要一致，AL1 位置不变。该阶段核验状态为 `ARCHITECTURE_COPY_LOADED_SAVED_REOPEN_READ_SCOPES_VERIFIED`，私有证据为 `runtime/parity-architecture-copy-reopen-1791635994866.json`。`typeCopyExecutionAccepted=false`；当时复制、放置、回滚等模型测试尚待各自有效预览及具体聊天批准，PNG 版面未验收；其后单次复制与保存核验及最新构建状态见下文。

2026-10-10 后续柱类型复制已经单次提交，用户手动保存及关闭重开后的完整已读范围两轮核验通过，`readScopePersistenceVerified=true`；该结论仅限已读取范围。源 27 项参数、134 项完整范围、29 项柱/轴网、236 个实例和 24 个旧类型不变，类型分页仅增加一个目标新类型。原生事件的附加元素仍 unresolved，全局 `closeReopenPersistenceVerified=false`、`typeCopyExecutionAccepted=false`、`allModelSideEffectsVerified=false`，rollbackVerification 仍 pending；不重复 Confirm 或移动 AL1。

2026-10-10 独立只读依赖查询源码双审、CoreTests 233/233、MCP 全量 714/714 通过。首次隔离编译因默认 API 路径不存在失败；纠正为本机实际 Revit 2027.3 API 后为 0 警告、0 错误，CheckOnly 通过，两份日志保留。新保存模型 fresh baseline 和拟用清单只读独立审查通过，当时注册申请为 PREPARED；随后本次具体申请已获用户明确批准，仅 Confirm 一次成功，当时为 `REGISTERED_MANUAL_RESTART_PENDING`。当前用户 2027 清单只切换 Assembly，原字节备份、受保护配置和模型保存基线核验一致；没有模型写入或自动保存/重启。用户随后手动重启，当前模块与获准构建匹配，能力及已保存范围读取通过，状态 `ELEMENT_DEPENDENCIES_LOADED_SAVED_SCOPES_AND_NATIVE_RELATION_READS_VERIFIED`。

`revit_element_dependencies` 只接受 `documentIdentity`、显式 `expectedRevision` 和 1..20 个唯一正安全整数 `elementIds`，MCP/原生均拒绝未知字段及非法值，原生另拒绝重复 JSON 字段。原生 UI 线程冻结结果并前后检查文档状态，MCP 严格复核响应及前后 context；没有事务、删除探测、激活、计划创建/确认、保存或文档打开路径。响应固定 `relationshipScope=native-logical-dependents-and-family-symbol-membership`、`modelWritesRequested=false`、`automaticSave=false`、`allModelSideEffectsVerified=false`。四根关系响应和33项关系范围两轮核验一致，源族成员包含源/新类型，新类型与附加元素相互列入原生依赖；`nativeRelationshipVerified=true`，`additionalElementPurposeVerified=false`、baselineAvailable=false、classification=unresolved。关系证据不能认证额外元素无害、全部依赖图、净模型差异或回滚，不能补出复制前基线。详见 `../docs/drawing-architecture-parity.md`。

用户已批准仅当前本地测试副本的自动保存/重启设计。`document-lifecycle.mjs` 提供固定预览、状态、索引范围核验和单次保存/退出/打开；`local-test-copy-supervisor.mjs` 与 `tools/test-copy-restart.ps1` 负责备份、原进程自然退出、新进程握手和跨进程许可。实现、最终隔离验证及具体构建独立复核已完成；最终具体申请已获批准并单次注册，回执为 REGISTERED_MANUAL_RESTART_PENDING，等待首次人工重启后的实载核验。尚未执行生命周期动作。使用说明与限制见 `../docs/local-test-copy-lifecycle.md`；既有模型计划和只读依赖接口不附带自动保存。

照明、建筑主体/房间/门窗/图纸、电气回路/导线/图纸工作流均支持 `explicit`、`ask` 和 `assisted`。`ask` 只返回问题；`assisted` 必须列出非空假设，结果为候选预览。空范围、未知顶层字段和工作流中的 `input.operations` 会被拒绝。需要直接提交结构化操作时，使用独立的 `revit.plan.create` 预览入口，仍需聊天确认才能执行。详见 `../docs/registered-planning.md`。

identity-acceptance.mjs / acceptance-helpers.mjs：五次稳定 identity 检查、严格项目副本校验、写入／回滚预览和精确电气快照核验。不自动提交计划。lighting.full 已有一个明确点位灯具接入既有配电箱的新回路创建及保存后受限验收证据；完整旧版照明场景和全部兼容路径仍须逐项验收，见 `../docs/goal-progress.md`。

连接器的 connected 属性可能不可查询；connectionStatusSupported=false 时状态为未知，不是 false/未连接。参数、端口坐标和电气系统关系仍返回。


预览的有效期以原生expiresAtUtc为准。v0.3.6默认给聊天确认120分钟，可在私有bridge配置中将planLifetimeMinutes设为15..480整数分钟。更长等待不会放宽文档/修订号校验，也不会自动确认或复活过期计划；旧DLL尚未重启时仍保留原有15分钟行为。

## v0.4.0：机电碰撞审查与原生出图首件

- 批次定位先过滤非模型构件，纯视图批次改为原生切换视图。定位后可收起为迷你看板，也可一键展开。
- 碰撞审查在锁定范围内扫描，区分已登记的非承重墙穿越，按原生实体证据推导冲突站距，并支持显式扩展机电类别。局部翻弯或底平变截面仍须单独通过原生审批、回读与回滚门禁；缺走廊、连接或净高证据的留表，不自动修复。
- 出图工具读取原生主轴、截面与面引用，支持施工图和加工图的视图规划，按实测边界审查图框与标注。尺寸及公差说明须有真实引用和项目规则。车库综合测试模型实景创建了加工 QA 图的三投影和三个视口；版面复核仍有重叠和标题越界，导出仅供审查。原生平面裁剪及尺寸引用回读失败的试验已回滚，不宣称施工整套图或加工合规通过。
- 支持以背面底边为基准生成独立明装协调族。已单独生成并验证一只配电箱包络 RFA，未载入工程。低位箱体和灯具无交通净空带证据时不判为净高达标。

## v0.3.9：机电深化协调与批次管控

- **独立偏好与三标签暗黑面板**：概览、设置、批次。「深化协调」与「允许自创缺失族」可独立开关；批次账本支持定位受影响构件，并提供受控的精准撤回入口。
- **原生深化执行器**：`split_and_reduce_duct_run` 在大型地下车库机电综合测试模型完成局部底平偏心变扁过梁，过梁处净高无损失，8 处已登记穿墙套管全部落位并经复核。`split_and_offset_mep_run`（局部翻弯绕行）与 `connect_duct_terminal_branch`（风口支管与变径）通过离线回归及 Revit 2027/2025 Release 编译，仍需补验更多实景管线工况。
- **协调族与 QA**：`RA_Gen_` 支持带原生连接件的参数化协调族或纯几何包络族；支持专用 QA 三维视图和独立 RFI SVG，SVG 不写入模型。实景批量落位 74 只车位协调灯具，受检范围内 0 碰撞，灯具未连接电路。协调族不等同于认证产品。
- **单端微调细分诊断**：`adjust_mep_curve_endpoint` 新增 `element_pinned`、`element_grouped`、`constraint_blocked`、`far_end_drifted`、`target_not_reached`、`far_connections_changed` 六种错误码；失败则回滚整个编辑事务，不自动解 Pin。

## v0.3.8：族库发现与套管碰撞预检

- 本机族库扫描优先使用 Revit 配置的库路径，并根据安装信息与常见目录布局发现非系统盘的 Autodesk 内容库。扫描只读、有界，并拒绝网络路径及链接路径。
- 套管计划在预览阶段检查宿主及已加载链接中的结构梁、柱、楼板和基础的实体碰撞，拦截时返回构件引用、交叠体积、标高及竖向侵入量。放置仍复核实际套管几何；穿墙登记不豁免结构碰撞，不开洞、不改链接。

## v0.3.7：分组计划与穿墙套管

- 修复 14 处分组计划校验：先剥离编排字段 `groupKey`，再按各操作的字段白名单校验，避免 `create_cable_tray` 等操作在 `group_isolated` 模式下被误拒。
- `generate_parametric_family` 新增 `mep_penetration_sleeve_round` 与 `mep_penetration_sleeve_rectangular`。用原生空心拉伸沿全长切空实体，再用布尔交集校验整孔畅通；生成的 `WorkPlaneBased` 协调族须独立载入。
- `place_penetration_sleeves` 支持通过 `ReferencePlane.GetReference()` 在本地基准面放置。每次尝试用 `SubTransaction` 隔离，失败不遗留试放基准面；回读中心、轴向、孔净尺寸和长度，矩形套管另核截面方向。不以墙、板或链接为宿主，不开洞。

## 源码许可

本包采用 [Apache License 2.0](LICENSE)，允许按许可条件商用、修改和分发；第三方许可保留。详见 [许可说明](../LICENSING.md)。

### Coordination batch preflight (read-only workflow)

From a module beside `workflows.mjs`, use
`import { planCoordinationBatch } from './workflows.mjs'` and call
`planCoordinationBatch({ mode, documentIdentity, expectedRevision, minClearanceMm, rows })`.
Pass the current coordination preference (`mode: "coordination"`), native revision,
and 1–100 rows. Each row supplies a unique `key`, `kind`, exact `service`,
`sources: [{ id, service }]`, measured `clearanceMm`, `clashes`, `warnings`,
`oneWay` and kind-specific `data`. Use millimetres; 2200 mm is the minimum.

- `wet_drop`: source pipe and reference head with matching systemId, wet classification,
  wide duct, remote-end proof and optional audit witnesses. IDs only request inspection;
  they cannot relax native before/after ownership and inert-object checks.
- `paired_borrow`: anchor/donor stock, measured bend radii and path points,
  reciprocal unbranched seam, verified linked deck and existing support reseat.
- `port_tee`: actual fitting and three outward legs as in `reviewPortLedTray`.
- `seismic_frame`: reviewed `screenSupportStations` record, run ID, brace side and frame
  envelope. Coordination only, not certified structural design.

See `tests/coordination-batch.test.mjs` for executable fixtures. Each result is a
`hold` with a reason or an atomic proposal requiring a native rollback probe.
This API never writes or issues approval. Submit reviewed candidates separately via
the existing native route/tee/support operations, verify native clearance, collision,
connectivity and rollback, and refresh the batch after every committed revision.

### Read-only runtime health

MCP tool `revit_bridge_health` reads `runtimeHealth` from an authenticated `revit.bridge.info` response. It does not inspect a document, alter settings, or trigger a reload. Older cores return `feature_not_loaded`.

The `bridge-runtime-health-v1` object has `schemaVersion`, `readOnly`, `scope`, `loadedVersion`, `hotReloadHostAvailable`, `hotReloadReady`, and `bridge`. Ready means the development host exists and allows reload, not that an update is installed or running.

Counters reset with the loaded core. `completed` and `failed` count authenticated commands whose outcome the server observed (excluding bridge-info probes), and the rolling 64-command sample provides `recentSampleCount`, `recentFailures`, and `recentMaxDurationMs` (queue plus execution). `lastErrorCategory` and `lastErrorUtc` are optional. The summary never exposes raw native error messages, tokens, model paths, or request contents.

### Paper-space layout and all-discipline delivery

`revit_drawing_audit` optionally takes `layoutViewId` and `layoutSampleId`. The sample must be a measured native dual-field tag. Once the title block, printable sheet, viewport and existing placement checks pass, the planner proposes heads and leaders inside the verified crop. A proposal is read-only. Reported review entries identify blocked targets and evidence; a separate approved plan and native annotation readback are required to apply a proposal.

For delivery, opt into `inventoryScope: "allDisciplines"` with `coordinationTakeoff: true`. Omitting scope keeps the legacy coordination inventory. In all-discipline mode, takeoff classifies Architecture / Structure / MEP / Other, and missing native quantities are not estimated. The `RA-` code remains derived from native instance `UniqueId`; a conflicting inherited code is replaceable only when an unchanged original proves ownership. IFC4 uses `RevitAuto_Identity.InventoryCode`, requires explicit Pset export, and is audited against native instance associations and the delivery ledger.

### Stage 3: offline coordination and delivery review

- `revit_coordination_route_preflight`: submit a straight-run snapshot in local chainage/lateral/elevation millimeters. Supply the outer section including insulation, highest finished floor, lowest soffit, lateral corridor limits, conservative obstacle boxes, fitting takeout, measured fitting envelope allowance (`fittingAllowanceMm` beyond the swept insulated run), and affected supports. The core checks the existing **Detailed Coordination** preference without reading the active model. It compares 30°, 45°, and 90° vertical and plan offsets, returns geometry/support proposals or bounded review reasons, and never creates a write plan. Check surveyed transforms, native fittings, physical connections, actual solids and rollback independently before any authorized write. A conservative box can reject a route that native solids would accept.
- `revit_cad_revision_diff` / `revit_cad_vertical_alignment`: pass semantic snapshots, not drawing paths. Use surveyed common-frame coordinates and stable feature keys, not arbitrary line order or nearest lines. A comparison returns an advisory difference/alignment ledger, never executable Revit operations. Cross-level alignment is not native connectivity. Optional reviewed vertical spans can prove gaps even when XY coincides. Unknown equivalences, duplicate or ambiguous matches, and unsupported continuation evidence must be reviewed rather than reconnected automatically.

#### Read-only delivery readiness

`revit_delivery_readiness` summarizes existing audit receipts. It **does not run audits, contact Revit, read files, export anything, or authenticate the submitted receipts**. Use a common opaque hex `scopeDigest` (32–64 lowercase characters) and exact numeric `revision` across the model-dependent receipts. Each evidence row has the SHA-256 of the original artifact, `complete`, `checked`, and `expected` (planned audit scope, not merely returned results). Store originals separately; do not pass paths or names. The runtime health row uses its own instance/runtime scope, not the model revision.

| Evidence key | Receipt-specific fields to carry from the original audit |
| --- | --- |
| `clashes` | `hardClashes` (exclude only explicitly registered penetrations), `warnings` from model audit |
| `clearance` | `lowestMm` from native headroom audit, across covered floor/support samples |
| `mep` | `openEnds` (after confirmed legal boundaries), `islands`, `oneWay` from disconnect and connected-component audits |
| `ifc` | `schema: "IFC4"`, `inventoryScope: "allDisciplines"`, `identityCovered`, `identityConflicts` from IFC4 Pset reconciliation |
| `boq` | `inventoryScope: "allDisciplines"`, `missing` from the coordination quantity takeoff; optional `missingHostCount`, `zeroQuantityCount`, `openingAreaUncalibrated`, `healthWarnings`, `healthBlockers` from the same BOQ extraction revision |
| `drawing` | `awaitingReview`, `overlaps`, `outOfBounds` from actual sheet evidence and label review |
| `bridge` | `sha256`, `complete`, and the structured payload from `revit_bridge_health` |

For BOQ opening quantities, use `openingAreaM2` and inspect `openingAreaSource`. The original `areaM2` and legacy rollups are not redefined. Health evidence is additive: hosted openings with no host or confirmed zero-quantity bodies warn in `fast` and block formal issue in `precision`; uncalibrated openings and heuristic findings are warnings. An older receipt without health evidence preserves its original evaluation, not a new health Pass.

Thresholds affect this **report only**. They never relax a native transaction gate. Minimum headroom cannot be configured below 2,200 mm; hard clashes and one-way connections remain zero-tolerance. A finding that violates a hard limit is a **Blocker** even if the remaining coverage is incomplete; otherwise omitted/partial/stale evidence stays **unknown**, not Pass. Unresolved soft findings are **Warning**. The output returns JSON with individual checks, coverage gaps and original digests, and a Markdown table.
### 阶段检查点（独立于建模档位）

- 默认关闭。面板先读 `revit_context_get` 返回的 `stageCheckpointSave.enabled`、`maxBackups`、`lastBackupPath`、`lastSavedUtc`；最近路径和时间仅对应当前本地模型，没有记录时为 `null`。只有明确要求变更偏好才调用 `revit_lifecycle_checkpoint_preference_set({enabled, maxBackups})`，范围 1–50，默认 10；该调用不保存模型。
- 显式的阶段收口流程：读取同文档修订，调用 `revit_lifecycle_checkpoint_prepare({documentIdentity, expectedRevision, stageId})` 获得 10 分钟预览，随后仅调用一次 `revit_lifecycle_checkpoint_save_once({operationId, requestSha256, authorization})`。快速档开启偏好时可用 `authorization: null`；快速档未开启或精细档，必须先由用户明确授权该预览，才可传 `CONFIRM_STAGE_CHECKPOINT_SAVE`。工具不自行证明聊天身份。不会在普通建模计划完成、切档、只读查询或 UI 初始化时自动保存。
- 原生检查当前 RVT 的身份、修订、固定本地磁盘文件及字节摘要；未落盘、只读、工作共享/云、正在编辑、有待提交计划、原生警告、未覆盖的碰撞检查或保存以来未解释的删除一律不放行。碰撞是有界的建筑、结构与机电模型类别原生实体扫描（含已加载链接），不接受调用方提交的“零碰撞”计数或豁免；无可信注册证据的碰撞按阻断处理。也不替代精细档的正式签发体检。
- 只有已校验的 `_checkpoints/<模型名>-<阶段>-<UTC yyyyMMdd-HHmmss>.rvt` 备份才可进入 `Document.Save()`。保存需匹配原生成功事件、文档清洁状态、同一文件路径及磁盘回读。回执提供 `backupPath`、`backupSha256`、`backupBytes`、`savedSha256`、`elapsedMs` 和 `health`。轮替只删私有账册中能验证文件身份及哈希属于插件的旧备份；其它文件保留。原生保存后若轮替失败，显示维护告警，不以重试保存处理。
- 遇断连、超时或 `save_outcome_unknown`，只读 `revit_lifecycle_checkpoint_get({operationId, requestSha256})`；不得重发保存。核心重载后若会话收据不可用，人工核对磁盘文件、备份及私有尝试记录。此流程不关闭、重启或重新打开 Revit。


<a id="hot-reload"></a>
### 双热重载和体检

- 标准入口 `node mcp/revit-custom.mjs`。已选择热重载时，用 `node mcp/revit-custom-hot.mjs`，原有 `--profile` 和显式模式保持有效。修改代理入口、依赖或客户端环境变量后需要重连。将 `REVIT_AUTO_MCP_HOT_RELOAD` 设为 `0` 可关闭自动切换。
- 代理在请求间隙检查 `mcp/` 顶层模块和配置，或响应 `runtime/mcp-hot-reload.trigger`。已有请求完成后才切换。新进程须通过初始化、目标身份、工具分组和清单校验。只恢复目标及工具选择，不重发建模请求。进程内临时句柄可能失效。工具清单改变时发送 `notifications/tools/list_changed`。
- `revit_toolsets` 的 `{"action":"list"}` 和 `revit_bridge_health` 返回的 `mcpHotReload` 可核对进程号、切换次数及失败状态。直接入口没有这个字段。候选进程失败时，旧进程保留，常规工具返回 `mcp_hot_reload_failed`。修正代码或核对目标后再试。若原进程已重启，先用 `revit_target_list` 核实身份，再显式切换。部分写入未核实时推迟热重载，先按现有流程复核。写入超时或结果不明时不得直接重发。
- C# 宿主是独立的一层。使用 `dev-hot-reload.ps1 -RevitYear 2027` 前核实对应年份、宿主和面板开关。只编译时追加 `-NoTrigger`。联机核对 `loadedVersion`、`hotReloadHostAvailable` 和 `hotReloadReady`。
- `.\scripts\revit-doctor.ps1 -RevitYear 2027 -Json` 在本目录新建独立会话，用合成的空证据调用隐藏的只读工具，然后核对对应年份的桥接，不读取模型。`-Offline` 跳过联机，`-WhatIf` 也跳过 MCP 启动和技能写入。`bridge_verified` 仅代表该目录已通过检查。`ambiguous` 要求核实多实例，`version_mismatch` 需要核对已加载版本，`review_required` 提示先复核未决写入。

### 工具档案和按需 Schema

未指定模式和档案时默认使用 `facade`。无需外部技能库或网关。用 `revit_toolsets` 搜索 `{"action":"search","query":"audit"}`，再通过下述入口查参数并调用。激活分组不会扩大 facade 列表。

需要直接列出全部常规工具时用 `REVIT_AUTO_SCHEMA_MODE=direct` 配合 `REVIT_AUTO_TOOL_PROFILE=full`。显式模式优先。未指定模式时，`--profile` 优先于 `REVIT_AUTO_TOOL_PROFILE`，显式档案沿用直接列出模式（`local` 仍使用极简模式）。例如 `node revit-custom.mjs --profile core` 或 `REVIT_AUTO_TOOL_PROFILE=cad_modeling`。可用档案包括 `core`、`cad_modeling`、`mep_coord`、`audit_delivery`、`full`、`local`，环境变量也接受 `cad,structure` 等组合。配置拼错时拒绝启动。

- `revit_toolsets`：以 `action` 选择 `list`、`activate` / `deactivate`（另须 `group`）、`profile`（另须 `profile`）或 `reset`。只影响本个 MCP 会话；可见集合实际改变时通知客户端。
- `REVIT_AUTO_SCHEMA_MODE=facade` 固定只列核心与三个工具控制入口。用 `revit_describe_tool` 获取目标工具完整输入 Schema；用 `revit_call_tool` 传 `{ name, arguments }` 按需调用。两者的 `name` 都接受逻辑 API 名或 MCP 工具名。
- 档案不是安全角色。切换分组、Schema 查询和转发不会授予写权限；转发仍走目标的参数校验、原回调和既有审批/授权门禁。不要用它替代计划预览或用户批准。

`revit_file_info` 只读检查本地 RVT/RFA/RTE 的 OLE 文件头和 `BasicFileInfo`，不调用或启动 Revit。可用 `path`、`paths` 或非递归 `directory` 三选一；`maxFiles` 默认 25、最多 100。未确认的版本或工作共享信息保持空值；这不是模型完整性检查。返回的中心路径仅是原文件记录，探针不会访问该位置，不宜用于公开日志。

### 多实例、弹窗与原生 API 只读帮助

- **多 Revit 实例**：未指定 `REVIT_AI_CONFIG` 时，MCP 发现本地版本／PID 注册，并验证 PID、进程启动时间和目标标识。多个活跃实例时返回 `ambiguous_target`；先用 `revit_target_list` 查看，再用 `revit_target_switch` 选 `targetId`（或 PID＋可选年份）。`{ reset: true }` 清除会话绑定。切目标不会切换 Revit 文档或改变模型；旧实例的计划不能在另一实例确认。注册中含本地令牌，不能对外分享。显式 `REVIT_AI_CONFIG` 仍独占，不扫描其他实例；未发现注册时才考虑 legacy 配置。
- **弹窗策略**：设置面板可分别选择“自动取消保存提醒（永不保存）”与“自动关闭外部工具失败通知”。保存提醒默认开启、外部工具失败默认关闭；只处理精确白名单，普通保存确认和未知弹窗原样保留。测试副本生命周期租约期间全部保留给停机门禁。无效本地配置禁止自动关闭；环境变量 `REVIT_AUTO_CLOSE_DIALOGS`、`REVIT_AUTO_CLOSE_SAVE_REMINDER`、`REVIT_AUTO_CLOSE_EXTERNAL_TOOL_FAILURE` 的 `false`/ `0` 只能关闭。通过 `revit_bridge_health` 查看有界且脱敏的 `modalDialogPolicy`。
- **原生 API 帮助**：`revit_api_help` 归 `admin`。用 `{mode:"search", query:"Wall", assembly:"RevitAPI"}` 查找当前已加载的公共类型，或用 `{mode:"type", query:"Autodesk.Revit.DB.Wall", memberKind:"methods", memberFilter:"Create", limit:20}` 查看声明签名。支持分页；短名不唯一时返回候选。不读取活动模型、不调用检索到的方法、不加载外部程序集。

### 按原始图纸复核模型

`revit_cad_model_review` 只读比较 CAD 与当前 Revit 清单。将原始 DWG、完整几何 JSONL 或目录传给 `cadFiles`，也可用 `cadInputDir` 读取目录直属文件。默认不启动提取。对 DWG 优先查找同目录及包内 `imports/cad-preflight`，再查包内 `work/cad-preflight*` 和 `work/*/cad-preflight`。自动复用须核对原图、提取副本、完整预检状态、几何字节数和 SHA-256。若无缓存且已配置 CAD 控制台，可显式启用 `extractDwg`。

查看 `cadInputs` 或工作簿「图纸来源与排除」确认读取范围。重复路径和相同几何只计一次。超时、失败、单卷窗口及仅摘要的记录不能作为完整图纸；行数触发 150,000 行上限时，`cad-preflight` 保留单卷上限并自动执行连续分卷完整提取（`cad-preflight-sharded-complete-review-logs`），逐卷核对 SHA-256、字节数、边界句柄连续性与实际行数后才允许复用。单张图纸未读取会保留原因，已读取成果可供局部复核。

结构图按文件独立识别图框后再配对。叠合板、预制构件的布置图框作为 `referenceLayouts` 保留，背景梁柱和板外包面积不重复计入主体，也不据此生成梁柱。实际预制板分块、叠合层厚度和扣洞工程量需另核。对账同时输出可复用的原图句柄核对（`drawingEvidence` 及工作簿「原图句柄核对」表），覆盖梁截面不符的边线/主标注/正交邻近标注/标高护栏、冲突梁候选分诊、未闭合承台轮廓及分界轴线基础组；传入 `includeOpeningReview: true` 时可同步对账门窗表（含叠放表隔离与无表头续栏）、建筑平面门窗块与 Revit 门窗实建清单。

### 批次步骤引用、CAD 空间查询和 PDF 复核

- **步骤输出引用**：保留原有 `@stepId`。少量明确支持的 ElementId 字段可用 `{"$ref":"copied.created[1]"}`；还支持 `elementId`、`changed[0]`、`evidence.materialId` 等白名单 ID。索引从 0 开始，必须指向已声明的前序步骤；隔离组不能跨组引用。原预览保留引用对象，执行前在当前事务组解析并按真实 ID 再验证。越界或原生参数不是 ElementId 时不默认代值、不放行；必须加载支持 `plan-step-ref-v1` 的后端。已有确证／数值专用输入仍不接受推迟引用。
- **CAD 空间工具**：`revit_cad_profile`、`revit_cad_query`、`revit_cad_cluster_text` 均读取单个 `geometry.jsonl` 或已核验分卷总清单 `manifest.json`，不启动 CAD。坐标用 JSONL 源坐标；`bbox` 看实体范围，`band` 用零基索引和实体中心确定 X/Y 带，两者互斥。后续分页必须沿用相同查询和未改变的文件或分卷摘要，游标只在创建它的 MCP 进程可用。文字聚类支持 `weak`、`normal`、`strong`，字高可显式回退，成组结果用于复核而不是建模授权。
- **矢量 PDF**：`revit_pdf_qa` 可查空白、文字重叠、有效纸框、字体、预期注记和两版差异；`revit_pdf_read_schedule` 优先读取有笔画网格，退回对齐推断时明确标记。未支持编码、加密、解压上限或以栅格为主的页面不能判 `clean`；工具不做 OCR，不替代实图确认。可把 QA 返回的精简 `deliveryReceipt` 作为 `revit_delivery_readiness` 的可选 `pdfQa`，形成第八项；省略后仍保留原七项。

### 建筑收口、图面装箱与局部复拍

- `revit_geometry_priority_join_plan` 只读接收已检查的相交/相邻对，按显式类别优先级输出候选 `join_geometry`；同级、证据不全和已满足项分别回执，不代为审批。
- `create_room_finishes`、`split_multilayer_wall`、`split_multilayer_floor`、`excavate_toposolid` 仅通过精确固定文档与修订的原子计划执行；旧插件缺少 `architecture-finish-site-v1` 时在预览派发前拒绝。类型均由调用方显式选定。不能审核的门洞或复杂几何不静默建造。
- `revit_sheet_pack_plan` 只读排版：可绘区、标题预留、禁放区及间距均纳入几何装箱，溢出项不缩放或强排。操作候选需审批、原生回读与实图复核。
- `create_family_legend` 要求现有图例、明确样板构件和既有类型；不凭空建图例，旧插件缺少 `legend-from-families-v1` 时拒绝。
- `revit_view_inspect_region` 需要精确固定文档与修订，归一化范围从裁剪局部坐标左下计算；临时裁剪回滚并复核文档、视图和 PNG 后才回执。不保存、不切换视图，断线不自动重放，旧插件缺少 `view-region-inspect-v1` 时拒绝。

### IFC 导出后检查与 IDS

- `revit_ifc_inspect`：从授权目录只读检查 `.ifc` STEP，支持 `topN`；返回文件 SHA-256、模式版本、类型计数、楼层、属性集、分类、构件码覆盖及不完整项。不打开 Revit，不解析实体几何用于验收。
- `revit_ifc_validate_ids`：传 `ifcPath`，以及 `idsPath` 或 `specifications`（二选一）；可用 `maxFailuresPerSpec` 限制样本。支持 [buildingSMART IDS 1.0](https://github.com/buildingSMART/Standards-builds/blob/main/IDS/1.0/ids.xsd) 六类条件，未知语义返回 `partial`，可确认的失败优先。拒绝 DTD/自定义实体和不安全正则；不替代完整 IFC/IDS 模式认证。 若数值涉及物理单位而未能确认以 IDS 所需单位表达，则返回未核实，不直接比较模型原始数值。
- `revit_delivery_readiness` 可接收上述工具的 `deliveryReceipt` 作为 `idsAudit`；可信计数的 pass/fail 分别映射 Pass/Blocker，partial、空验证或矛盾计数为 unknown。未提供不改变既有检查项。回执仅为调用方提供的证据，不代表签发审批。

### Revit 版本边界

2025/2026 使用 `net8.0-windows`；2027 使用 `net10.0-windows`。2024 及更早（`net48`）不支持。MCP 根据所选实例真实宣告的 `features` 前置拒绝不可用的原生工具，不以年份猜测已加载功能。`install-v27.ps1 -RevitYear <年份> -DryRun` 可只读核对该年实例。正式离线构建用 `build-v27.ps1` 分别选择 `-RevitYear 2025`、`-RevitYear 2027` 并提供互不相同的 `.tmp/verify-*` 输出目录。


### 防漏建完整度（只读）

`revit_audit_run` 省略 `auditScope` 时保留全量审计。新版本可选以下范围。

| 范围 | 返回内容 |
|---|---|
| `overview` | 分类计数、警告与警告分组 |
| `architecture` | 概况及建筑几何，支持 `deepSteelGeometry` |
| `completeness` | 仅防漏建快照，支持 `completenessOptions` |
| `full` | 上述检查、电气标记和设备端口，可加 `includeBimHealth` |

检查 `auditCoverage` 中各项是否执行。未扫描的部分不得按零问题处理。
显式选范围需要原生能力 `scoped-model-audit-v1`。连接旧核心时，图模对照、
批次汇总和视觉复核会沿用原来的全量查询。显式选项不兼容时直接报错。

1. 从 `revit_cad_semantic_extract` 或 `revit_cad_build_pipeline` 保存
   `expectedScopeLedger`。含多个图幅时传 `scopeOptions.frames` 标定图幅
   范围及偏移；只有核实坐标同属模型内部毫米系才声明
   `scopeOptions.coordinateFrame: "revit-internal-mm"`。无法可靠识别的
   图幅和图元保留待复核；没有输入证据不表示没有漏项。
   单层图幅可在同一帧内填 `floorKey`、`elevationMm`、`elevationHandle`。
   标高以项目原点为基准，单位为毫米。句柄须对应帧内唯一可核对的标高文字，
   例如图上标注 +5.100 时填 5100。台账里的已确认标高与原生层在 1 mm 内
   唯一对应时才按实测高度绑定。有重名、同高或显式层名矛盾时需要复核。
2. 读取 `revit_context_get` 的文档身份与修订。用
   `revit_audit_run` 传同一文档的 `expectedRevision` 和
   `completenessOptions.scopeDigest`（范围各输入的已审核摘要），取
   `completenessAudit`。该层回报首层有效地坪覆盖、门窗净法向贴合、墙端
   接触及定位。指定已核实的首层或轮廓可消除层/轮廓歧义。架空、天井、井道
   等只按有依据的几何排除；未知轮廓、3D 几何或 2D 描线不可当作通过。
3. 调用 `revit_cad_completeness_diff`，传入同一
   `scopeDigest`、`documentIdentity`、`revision`、上面两份结果
   （字段名 `expectedScopeLedger` 和 `nativeReadback`），或省略
   `nativeReadback` 并传 `nativeOptions` 收集固定文档修订的原生审计。
   CAD 差项的 `exemptions` 要逐条填写对应范围 ID、原因类别、CAD 句柄、
   坐标和依据；构造声明 `constructionExemptions` 要逐条匹配原生问题
   代码、构件 ID、坐标及句柄，门窗声明还须匹配实测偏移。
   可直接传含 `completenessAudit` 的整份原生回执，内外文档及修订必须一致。
   `reviewGroups` 汇总复核原因和操作建议，`coverageSummary` 分列未覆盖面积与定位框，
   `levelBindings` 保留采用的楼层依据。墙体断口可查 `gapStart`、`gapEnd` 及 `gapLengthMm`。
   同一地坪的定位框仅用于定位。完整阻断、未核和排除记录分别见
   `findings`、`uncertainties`、`waived`。
   门窗按完整编号核对实例、类型和族名，保留防火等级及型号后缀。
   有分层数量列时，除合计外还核对每层，缺格或矛盾留待复核。
   `revit_boq_export` 的 CAD 对账表沿用同一规则，已筛选或截断的明细不补零。
4. 快速档以 `modelingMode: "fast"` 输出非阻塞的「阶段漏项与构造风险清单」。
   正式签发在 `revit_delivery_readiness` 用 `modelingMode: "precision"`，
   除原有证据外附 `completeness: { documentIdentity, expectedScopeLedger,
   nativeReadback, exemptions?, constructionExemptions? }`。工具重新计算
   差量，不接受简单的通过布尔值；任一已知 P0 或缺证据使
   `readyForIssue` / `formalIssueReady` 为 false。体检不写模、不代替签发审批，
   也不将调用者传来的快照当作经过数字签名的证据。

### 宿主窗框居中与构造完整度

- `generate_parametric_family` 的 `hosted_window` / `hosted_smoke_awning`
  默认 `frameNormalOffsetMm: 0`；可选有限值 −100 至 +100 mm，正向朝族的外侧。
  先核对可唯一识别的原生宿主中心面及两侧面，再按实际位置生成固定窗框、平面窗框线和活动扇。
  参数范围是输入上限，不保证任何具体墙厚均可放下；证据不足或偏出可用墙厚时不能放行。
  输出为独立 RFA，不覆盖原族或自动载入。
- 审查并加载目标族后，用 `change_hosted_opening_type` 原位换型，
  验证时可显式传 `expectedWindowFrameNormalOffsetMm: 0`。该路径不能同时
  改洞口尺寸或使用门框贴面检查。目标是新生成的受控窗时即使不给此字段仍核验；
  宿主、洞口、窗台、方向、开启状态和窗框位置证据不足时回滚。
  族生成与首件项目换型是两个不同检查。
- 构造审计仅在原生证实反坎顶与同轴上墙底完整贴合时消除孤墙提示，
  不豁免平面断口。坡屋面按多个有证据的向上坡面投影及檐脊真实 Z 值复核；
  不把包围盒当屋面、平屋面当坡屋面，也不以屋面匹配替代楼层或地坪闭合。
- 对正交柱实体逐段核对水平面面积与实体总体积，按实际切口检查墙端。
  不规则柱、网格、多实体和超出预算的项目保持未核实。窗平面可识别本插件
  生成的成对固定框标记。普通门开启扇的长线不能证明门框偏位。审计仅采样
  各层代表性平面，仍需结合实际视图检查。
