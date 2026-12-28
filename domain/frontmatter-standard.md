---
name: frontmatter-standard
description: "revit-auto 领域 SOP 文档的 YAML frontmatter 元数据标准与编写约定。"
version: "1.0.0"
updated: "2026-12-28"
authority: domain-wins
tags: [governance, sop, frontmatter]
---

# `domain/` SOP Frontmatter 标准

每份 `domain/*.md`（`README.md` 除外）必须在文件首部包含标准 YAML frontmatter：

```yaml
---
name: kebab-case-id
description: "一句话说明本 SOP 解决什么工程问题及适用触发场景。"
version: "1.0.0"
updated: "YYYY-MM-DD"
authority: domain-wins
tags: [tag1, tag2]
---
```

## 必填字段

- `name`：与文件名（不含 `.md`）一致，小写 kebab-case。
- `description`：简明中文摘要，说明用途与触发场景。
- `version`：语义化版本号。
- `updated`：最近修改日期（`YYYY-MM-DD`）。
- `authority`：固定 `domain-wins`，声明方法论冲突时以本层为准。
- `tags`：检索标签数组。

## 维护纪律

1. 正文使用简体中文，技术标识、工具名、参数名与错误码保留原始英文反引号形式。
2. 禁止写入私有客户名、真实工程路径、凭据或一次性临时运行 ID。
3. 每次新增或删除 SOP 同步更新 [`domain/README.md`](./README.md)，并通过 `node tools/qa-static-gates.mjs`。
