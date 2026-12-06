# revit-auto

**English** | [简体中文](README.zh-CN.md)

A local Revit 2027 automation toolkit for turning CAD evidence into native BIM, checking model quality, and handing off drawings and quantities. It pairs a Node.js MCP server with a native Revit add-in. Use a disposable model copy first.

> **Demo Video (46s):** [Watch on Bilibili (`BV1zsC5zeE7M`)](https://www.bilibili.com/video/BV1zsC5zeE7M/) · [Download 1080p MP4 (`v0.1.0` Release)](https://github.com/unknown-sama-ff/revit-auto/releases/download/v0.1.0/revi-revit-auto-promo-16x9.mp4)

```mermaid
flowchart LR
  A["CAD / MCP client"] --> B["Preflight and semantic candidates"]
  B --> C["Exact plan preview and approval"]
  C --> D["Local bridge and Revit 2027 add-in"]
  D --> E["Native Revit transactions"]
  E --> F["Readback, audit, images and quantities"]
```

## What has been exercised in Revit

| Area | Verified examples and limits |
| --- | --- |
| Architecture | CAD-guided first-floor rebuild, opening overlap audit, and native tests for curtain panels and mullions, a sloped roof, and a shaped floor with an opening. |
| Structure | Pile and pile-cap placement with native solid extents; steel beam, brace, open-web joist, and a native truss with member readback. No structural design certification. |
| Site | Native shaped terrain and an offset subdivision, with elevation readback and a spot check of the architectural link's coordinates. |
| HVAC | Snowdon sample closed-loop benchmark, including native duct routing and an inline damper. |
| Plumbing | Snowdon sample native pipe and fitting benchmark, including pressure and gravity-routing checks. |
| Electrical | Snowdon sample benchmark for native tray, conduit and circuit-related workflows. |
| Clash and links | Snowdon: detected a native solid intersection against a rotated and translated link; separately measured 155.7 mm against a 300 mm clearance requirement and verified 305.7 mm after an approved shift of the connected route. Unloaded links, unsupported solid geometry and truncated sweeps do not count as clear. |
| Revit panel and undo | Observed progress live; located recently created elements; verified one native Undo removed all three items of a test batch. If the current view cannot show them, Revit may ask whether to find another view. |
| Views and delivery | Native views and audited export artifacts exercised; the examples below are view images, not construction deliverables. |
| BOQ | Native element quantities can be extracted; local pricing tables and units require separate verification. |

The controlled CAD-to-MEP replay rebuilt one closed route per discipline (duct, pipe and cable tray), with all 48 physical ports connected. It used reviewed mappings from the exported drawing, not unattended recognition of a complete floor. Snowdon also verified a closed L1–L2 pipe loop generated from aligned floor inputs, with all 16 physical ports connected and no added Revit warnings. The Chinese CAD preflight separates reviewed plan regions from details, schedules and borders, and reports possible proprietary proxy entities for review. Chinese MEP layer and size labels were exercised with synthetic data, not a complete domestic MEP drawing set.

Exact nearest points are reported only for certified solid features. Automatic avoidance in the verified case moves a complete host-side connected component in Z, after preview; it does not create a split-and-reconnect dogleg or certify engineering compliance. The matrix describes tested cases, not universal model or drawing coverage.

## Showcase

Only cropped, metadata-stripped view images are shown. Private project inputs, model files, client paths, title blocks and acceptance logs are not distributed.

| Building and structure | MEP |
| --- | --- |
| [Building axonometric](docs/showcase/building-axonometric.png) | [Snowdon sample inline HVAC damper](docs/showcase/sample-hvac-damper.png) |
| [Pile and cap joint](docs/showcase/foundation-joint.png) | [Snowdon sample plumbing loop](docs/showcase/sample-plumbing-loop.png) |
| | [Snowdon sample electrical tray](docs/showcase/sample-electrical-tray.png) |

![Building axonometric](docs/showcase/building-axonometric.png)

## Quick start

Requires Windows, licensed Autodesk Revit 2027, a .NET SDK compatible with the native project and a Node.js version compatible with the pinned MCP dependencies. Close Revit manually before installing. Keep this checkout in place after installation.

```powershell
.\scripts\install-revit2027.ps1 -WhatIf
.\scripts\install-revit2027.ps1
```

If Revit is installed in a nonstandard directory, pass its install directory to `-RevitInstallDir`. The installer uses per-user registration, refuses to overwrite an existing registration, and does not edit any MCP client config. See [the sanitized MCP configuration](scripts/revit2027-mcp.example.json): replace the placeholder with the checkout directory and add the resulting entry to your client. Launch Revit manually, load the add-in, and call `revit_context_get` against an isolated RVT copy before attempting a write.

```powershell
.\scripts\uninstall-revit2027.ps1 -WhatIf
.\scripts\uninstall-revit2027.ps1
```

Uninstall removes only the matching per-user registration for this checkout. It leaves models, runtime data, client configuration and the source checkout alone.

Changes go through a preview and an approval bound to the exact plan. Geometric and connector checks retain the applicable 0.1 mm / 1 mm acceptance limits; missing evidence is reported separately. No automatic saving, document switching or rebooting is implied by the workflow.

See [license](LICENSE), [licensing details](LICENSING.md), and [third-party notices](THIRD_PARTY_NOTICES.md).
