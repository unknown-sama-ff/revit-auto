# v6.11.0 · Setup checks and dual hot reload

Use the hot host and MCP proxy together with `scripts/install-revit2027.ps1 -HotReload`. New Codex and Claude Desktop registrations use the proxy when the corresponding registration switches are selected. Standard mode keeps the direct entry. Existing entries remain untouched. To upgrade a direct entry, back up its settings, select `mcp/revit-custom-hot.mjs` and reconnect.

- **Setup checks**. Run `.\scripts\revit-doctor.ps1 -RevitYear 2027` with your year. Use `-Offline` before opening Revit. The probe uses a fresh session and exercises a hidden read-only tool. It does not open a model, prove a particular client is connected, or approve any edits.
- **DWG preflight**. Local AutoCAD Core Console discovery checks Autodesk signatures and version metadata. Explicit paths take priority. AutoCAD remains optional for Revit-only workflows.
- **Modeling skill**. Preview with `.\scripts\revit-doctor.ps1 -WhatIf -InstallSkillFor Codex,ClaudeCode,Cursor`. Select only the clients you want, then remove `-WhatIf`. Existing files are preserved.
- **Safe reload**. The proxy waits for idle requests, restores target identity and tool choices, and rejects a mismatched Revit process. No modeling requests are replayed. An invalid edit leaves the previous worker available for diagnostics.

## 中文说明

安装时选择 `-HotReload`，新注册的 MCP 可配合 Revit 宿主实现双热重载。保留已有配置。直接预检 DWG 时自动查找 Autodesk 签名有效的 Core Console。建模技能按客户端选择安装。

先运行 `.\scripts\revit-doctor.ps1 -Offline` 验证本地 MCP，再手动启动对应年份的 Revit，去掉 `-Offline` 验证桥接。体检不会打开或修改项目，也不等同于真实图纸或模型验收。

Use the DLL matching your Revit year and verify it against `checksums.sha256`. For the complete hot host, MCP, scripts and skill, follow the README in the tagged source.
