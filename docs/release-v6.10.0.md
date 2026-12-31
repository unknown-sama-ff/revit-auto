# v6.10.0 · On-demand MCP tools by default

The MCP server now starts in `facade` mode when no mode or profile is configured. It lists core tools and three controls. No external skill library, gateway or separate CAD MCP server is required.

- Search with `revit_toolsets`, inspect parameters with `revit_describe_tool`, then use `revit_call_tool`. Validation, write approvals and experimental opt-ins still apply.
- New Codex and Claude Desktop registrations use facade mode. Existing registrations are preserved. Check the configured path if you moved your checkout.
- For clients that call every tool directly, set `REVIT_AUTO_SCHEMA_MODE=direct` and `REVIT_AUTO_TOOL_PROFILE=full`, then reconnect. Explicit profiles retain their previous behavior when no mode is set.
- Revit-only workflows can skip AutoCAD. Direct DWG preflight requires AutoCAD Core Console. Provide the path to `accoreconsole.exe` via `consolePath` or `REVIT_AI_DWG_CONSOLE_PATH`, or reuse extracted preflight JSON.

## 中文说明

默认启用按需调用，无需额外技能库、网关或独立 CAD MCP。旧脚本若需直接调用全部常规工具，请设置上述 `direct` 和 `full` 后重连。已有注册保留原配置，写入审批规则不变。仅使用 Revit 可跳过 AutoCAD，直接预检 DWG 需要 AutoCAD Core Console，也可复用已提取的预检 JSON。

## Downloads

Use the DLL matching your Revit year (2025 or 2027) and verify it against `checksums.sha256`. For a complete installation, follow the README in the tagged source. No live model acceptance is claimed.
