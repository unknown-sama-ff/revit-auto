# Release v6.7.1

## Summary

Targeted hotfix verified live in Revit 2027 resolving a Windows Named Pipe ACL initialization error introduced in `v6.7.0`:

- **Windows Named Pipe ACL Listener Fix (`v27/NamedPipeCommandServer.cs`):**
  - Removed the redundant `PipeOptions.CurrentUserOnly` flag from `NamedPipeServerStreamAcl.Create(...)` when passing an explicit current-user SID `PipeSecurity` DACL (`BuildCurrentUserPipeSecurity()` already applies a protected `FullControl` DACL exclusively for `WindowsIdentity.GetCurrent().User`).
  - Previously, .NET threw `ArgumentException: 'pipeSecurity' must be null when 'options' contains 'PipeOptions.CurrentUserOnly'`, causing the add-in to fall back to loopback TCP instead of binding `\\.\pipe\revit-auto-<year>-<pid>-<nonce>`.
  - Verified live in Revit 2027 (`transport: "named_pipe+tcp"`, `pipe-<year>-<pid>.json` registration, and read-only queries routed over Named Pipe).

## Installation & Verification

Select the prebuilt DLL matching your Revit year (`RevitAutoV27-2027.dll` or `RevitAutoV27-2025.dll`), update the matching MCP source, and reload your MCP host (or hot-reload via `dev-hot-reload.ps1` / `mcp/revit-custom-hot.mjs`). Prebuilt Revit 2026 binaries are not attached.
