# Revit 模型交付配方预检

运行 `node mcp/delivery-preflight.mjs recipe.json`。它检查本地 Windows 源路径、输出重名和覆盖风险、链接和导出是否引用了配方中的模型，以及相对链接约束，并输出配方 SHA-256。输入沿用 revit-mcp-next 的配方字段；只检查其中与路径和引用有关的部分：

```json
{
  "projectId": "example",
  "recipeVersion": "1",
  "deliveryId": "issue-1",
  "packageName": "issued",
  "destinationRoot": "R:\\deliveries",
  "sourceModels": [
    {"id": "shell", "sourcePath": "R:\\working\\shell.rvt", "targetFileName": "A.rvt"}
  ],
  "linkRules": [],
  "coordinates": {"preserveLinkTransforms": true, "packagedLinkPathType": "relative"},
  "exports": [{"format": "ifc", "modelIds": ["shell"]}]
}
```

工具只读取指定的 JSON，不打开模型、不读取配方内的目录、不执行清理或导出，也不批准交付。它无法证明文件存在、目录没有链接或目标未被占用。退出码 0 代表预检通过，2 代表拒绝；会输出不包含项目路径的 JSON。
