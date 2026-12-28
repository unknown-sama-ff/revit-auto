# revit-auto 领域 SOP 总索引（`domain/`）

本目录是 **人机共享的工程方法论权威层**（简体中文），定义 CAD 转 BIM 几何提取、节点构造、机电协调、数据溯源、工程量与交付质检的规则和口径。

## 权威层级

1. **`domain/*.md`（方法论权威）**：规定工程公式、边界、容差、扣除口径与失败判据。当 Skill、提示词或模型常识与 `domain/*.md` 冲突时，**以 `domain/*.md` 为准**。
2. **`skills/*/SKILL.md`（薄编排层）**：规定阶段流程与 MCP 工具调用顺序，通过链接按需引用本目录。
3. **Tool Schema / 代码实现（执行与门禁层）**：在运行时强制校验参数、审批与原生回读。

## SOP 触发索引

| 触发场景 / 关键词 | 文件 | 说明 |
| --- | --- | --- |
| YAML frontmatter、新增 SOP、文档标准 | [frontmatter-standard.md](./frontmatter-standard.md) | 领域文档元数据规范 |
| 数据来源、默认值、覆盖率、缺值、分页一致性 | [data-provenance.md](./data-provenance.md) | 最小数据卡与三层覆盖率判据 |
| 假绿灯、踩坑、反例、误判、材质发灰、漏墙 | [anti-lessons.md](./anti-lessons.md) | Append-only 负面教材集 |
| 双线墙、区间扣减、幕墙、防火卷帘、门窗同向匹配、斜墙、退台轮廓 | [cad-double-line-wall-and-openings.md](./cad-double-line-wall-and-openings.md) | 建筑平面墙体与门窗提取 SOP |
| 女儿墙、混凝土翻边、金属栏杆、屋面天窗井、风井、跨层楼梯 3D 路径、材质外观 | [roof-parapet-railing-and-stairs.md](./roof-parapet-railing-and-stairs.md) | 竖向收口、楼梯与视觉一致性 SOP |
| 机电协调、净高 2.20 m、避让优先级、一级红线、二级放行、两遍推进 | [mep-coordination-and-headroom.md](./mep-coordination-and-headroom.md) | 机电深化协调与二级审批 SOP |
| 交付前 5 维核对、防漏建、BOQ 洞口面积、GB 50500、IFC4、IDS、PDF 质检 | [delivery-boq-ifc-qa.md](./delivery-boq-ifc-qa.md) | 交付收口与验收门禁 SOP |

## 校验

新增或修改 `domain/*.md` 后运行：

```powershell
node tools/qa-static-gates.mjs
```

静态门禁会自动核对每份 SOP 的 YAML frontmatter 必填字段与本索引的双向链接完整性。
