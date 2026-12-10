# RevitAuto v0.5.1

## English

- **Default Simplified Chinese Naming**: New coordination families, service tags, views, sheets, and filters default to Simplified Chinese while remaining backward-compatible with existing English prefixes and explicit names.
- **L2–L4 MEP Continuity & Coordination Engine**:
  - Continuous elevation window screening against verified floors, overhead bounds, obstacles, and fitting deductions.
  - Adaptive vertical bend angle selection (`45° → 30° → 22.5° → 15° → 7.5°`), horizontal offset bypass routing, native cable-tray transitions, and same-transaction non-load-bearing wall penetration sleeves without modifying linked models or cutting openings.
  - Native air-terminal-to-duct branch connection, wall-hydrant side-inlet branch routing, and zero-crash transaction auditing for Revit engine auto-purged unused `FamilySymbol` and merged MEP systems.
  - Automatic service identity & filter-color inheritance across newly bridged segments, fittings, and sleeves in all project views.
- **Obsidian Prism Status Panel UI**:
  - Unified rounded-rectangle status badges (`CornerRadius(8)`), clearer batch history labels separating operation steps from affected elements/views/filters, disabled highlight buttons with live status hint while AI is executing, and expanded 4-combination tooltips for Modeling Mode × Detailed Coordination.

## 简体中文

- **默认简体中文命名规范**：新建协调族、服务标识、视图、图纸与过滤器默认采用规范简体中文，同时向后兼容已有英文前缀与显式名称。
- **L2–L4 机电连续贯通与深化协调引擎**：
  - 支持基于已核验底板、顶界、障碍物与管件扣除的整线标高窗口预审；
  - 沉淀自适应缓坡垂直翻弯（`45° → 30° → 22.5° → 15° → 7.5°`）、水平侧移绕行、原生桥架变径及同事务非承重墙防火套管（严禁修改链接或开洞）；
  - 支持外贴风口原生接通风管、消火栓侧进水三通支路接通，以及针对 Revit 内核自动回收 0 实例废弃族类型与系统合并的零崩溃事务门禁审计；
  - 新增桥接管段、弯头、变径与套管自动继承服务标识与全视图着色过滤字段，杜绝灰色未着色补丁。
- **状态面板 UI 优化**：
  - “已连接”状态框统一为圆角长方形；批次历史按「步操作」与「构件 / 视图 / 过滤器」精准分类标注；AI 执行中自动置灰定位按钮防误触；「建模模式 × 深化协调」悬浮提示补齐 4 种组合效果说明。
