---
name: data-provenance
description: "BIM 数值可信度、来源标注、原始读取状态与三层覆盖率统计规范。"
version: "1.0.0"
updated: "2026-12-28"
authority: domain-wins
tags: [provenance, coverage, audit, boq, data-quality]
---

# BIM 数据溯源与三层覆盖率规范

## 核心原则

字段有值不等于结论成立；单次查询返回完整不等于模型在跨请求期间未发生变化。所有用于计算、汇总、对账或签审结论的数据必须保留来源证据。

## 数值来源与状态分类

| 维度 | 取值 | 规则 |
| --- | --- | --- |
| **来源 (`source`)** | `observed` / `inferred` / `defaulted` / `manual` / `missing` | 实测回读与推算/默认值必须分开；人工确认不会把 `defaulted` 变成 `observed` |
| **读取状态 (`readState`)** | `normal` / `blank` / `notAvailable` / `notEvaluated` / `error` / `truncated` | 空值、不可用与未评估**绝不等同于 0** |
| **文档绑定** | `documentIdentity` + `expectedRevision` | 批处理跨页读取中途若身份或修订漂移，整批作废重读 |
| **单位** | 原始单位与换算值分开保存 | 长度/面积/体积/厚度不得混加，厚度与比率不可求和 |

## 三层覆盖率模型

严禁把覆盖率压扁为单一百分比（否则会把图纸缺件误记为建模漏建，或掩盖未核查对象）：

1. **应有范围（Declared Scope）**：原图纸、明细表或规范清单声明存在的总量。
2. **本机可用（Available Evidence）**：当前可解析/已加载的图纸或构件（进一步区分**已处理**与**待处理**）。
3. **缺件/受限（External Gap / Unknown）**：未提供图纸、代理实体、未加载链接、截断扫描或未知几何——单独列清单，绝不计为“0 问题 / 通过”。

## 报告纪律

- 若存在分页截断、`truncated: true`、`unknownGeometry > 0` 或未校准洞口口径，不得输出“全量零碰撞 / 全量齐全”，必须保留母数并标注 `partial` 或 `unknown`。
- 6 位以上 ElementId、具名构件清单、实测尺寸/面积/数量及 Revit 原生类型名必须源自**本轮**工具输出。
