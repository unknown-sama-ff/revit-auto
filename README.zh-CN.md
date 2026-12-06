# revit-auto

[English](README.md) | **简体中文**

面向 Autodesk Revit 2027 的本地自动化工具集，用于将 CAD 图纸证据转化为原生 BIM 模型、执行模型质量检查，以及交付视图与工程量数据。项目由 Node.js MCP 服务端与原生 Revit 插件组成。**请务必先在可丢弃的模型副本上使用。**

> **演示视频（46 秒）：** [在 Bilibili 观看（`BV1zsC5zeE7M`）](https://www.bilibili.com/video/BV1zsC5zeE7M/) · [下载 1080p MP4（`v0.1.0` Release）](https://github.com/unknown-sama-ff/revit-auto/releases/download/v0.1.0/revi-revit-auto-promo-16x9.mp4)

```mermaid
flowchart LR
  A["CAD / MCP 客户端"] --> B["预检与语义候选提取"]
  B --> C["精确方案预览与审批"]
  C --> D["本地桥接与 Revit 2027 插件"]
  D --> E["原生 Revit 事务执行"]
  E --> F["回读、审计、视图与工程量"]
```

## 已在 Revit 中验证的能力与边界

| 领域 | 已验证示例与当前边界 |
| --- | --- |
| 建筑（Architecture） | 基于 CAD 引导的首层重建、洞口重叠审计，以及幕墙嵌板与竖梃、坡屋顶和带洞口异形楼板的原生测试。 |
| 结构（Structure） | 桩与承台布置（含原生实体外包检查）；钢梁、支撑、空腹钢梁及带杆件回读的原生桁架。不代表结构设计合规认证。 |
| 场地（Site） | 原生异形地形与偏移子区域创建，附带高程回读及建筑链接模型坐标抽检。 |
| 暖通（HVAC） | Snowdon 官方样例闭环基准测试，包含原生风管路由与管内风阀布置。 |
| 给排水（Plumbing） | Snowdon 官方样例原生管道与管件基准测试，包含压力管与重力排水路由校验。 |
| 电气（Electrical） | Snowdon 官方样例原生桥架、线管及回路相关工作流基准测试。 |
| 碰撞与链接模型 | Snowdon 实测：检出旋转并平移后的链接模型原生实体相交；另单独针对 300 mm 净距要求量测出 155.7 mm，并在审批通过后平移连通管段复核达到 305.7 mm。未加载链接、不支持的实体几何及被截断的扫描不视为无碰撞。 |
| Revit 面板与撤销 | 实测实时批量进度展示、最近创建构件一键定位，以及单次原生撤销（`Ctrl+Z`）完整撤回测试批次全部 3 个构件。若当前视图无法显示目标构件，Revit 可能会提示是否切换到其他视图。 |
| 视图与交付 | 已验证原生视图与受审计的导出产物；下方展示均为视图截图，并非正式施工图交付件。 |
| 工程量（BOQ） | 支持提取原生构件工程量；本地定额计价表与计量单位需另行核对。 |

在受控 CAD 转机电（MEP）复现测试中，项目为风管、管道与电缆桥架三个专业各重建了一条闭合路由，全部 48 个物理端口均已连通。该测试采用的是导出图纸经复核后的映射关系，并非全楼层的无人值守自动识别。Snowdon 样例同时验证了由对齐楼层输入生成的 L1–L2 跨层闭合管道回路，全部 16 个物理端口连通且未新增 Revit 警告。中文 CAD 预检可将经复核的平面区域与大样图、明细表及图框分离，并报告可能存在的天正等第三方自定义代理实体以供人工复核。国标机电图层与管径尺寸标注目前基于合成数据完成验证，尚未在完整国内机电成套施工图上做全量实测。

仅对经过核验的实体特征报告精确最近点。在已验证的自动避让案例中，系统会在预览审批后沿 Z 轴整体平移宿主侧连通管组，暂不执行拆管翻弯（split-and-reconnect dogleg）路由，也不代表工程规范合规认证。以上矩阵描述的是已测试场景，并不等同于通用模型或全量图纸覆盖。

## 实测展示（Showcase）

以下仅展示经过裁剪并剥离元数据的视图图像。私有项目输入、模型文件、客户端路径、图签及验收日志均不随仓库分发。

| 建筑与结构 | 机电（MEP） |
| --- | --- |
| [建筑轴测视图](docs/showcase/building-axonometric.png) | [Snowdon 样例管内暖通风阀](docs/showcase/sample-hvac-damper.png) |
| [桩与承台节点](docs/showcase/foundation-joint.png) | [Snowdon 样例给排水回路](docs/showcase/sample-plumbing-loop.png) |
| | [Snowdon 样例电气桥架](docs/showcase/sample-electrical-tray.png) |

![建筑轴测视图](docs/showcase/building-axonometric.png)

## 快速开始

运行环境要求：Windows、正版授权的 Autodesk Revit 2027、与原生插件项目兼容的 .NET SDK，以及与锁定依赖兼容的 Node.js 版本。安装前请手动关闭 Revit，安装完成后请勿移动本代码仓库目录。

```powershell
.\scripts\install-revit2027.ps1 -WhatIf
.\scripts\install-revit2027.ps1
```

若 Revit 安装在非默认目录，请通过 `-RevitInstallDir` 参数传入安装路径。安装脚本仅执行当前用户级（per-user）插件注册，拒绝覆盖已有注册，且不会修改任何 MCP 客户端配置文件。请参考[脱敏后的 MCP 配置示例](scripts/revit2027-mcp.example.json)，将占位符替换为本仓库目录后手动添加到你的客户端配置中。随后手动启动 Revit、加载插件，并在尝试任何写入操作前，先在隔离的 RVT 副本上调用 `revit_context_get`。

```powershell
.\scripts\uninstall-revit2027.ps1 -WhatIf
.\scripts\uninstall-revit2027.ps1
```

卸载脚本仅移除与当前仓库匹配的当前用户级注册项，不会影响模型文件、运行时数据、客户端配置或源码目录。

所有修改均需经过预览并与精确方案绑定的审批流程。几何与连接器校验严格保留 0.1 mm / 1 mm 验收容差；缺失证据将单独报告。整个工作流不包含任何自动保存、自动切换文档或自动重启 Revit 的行为。

详见 [许可证（LICENSE）](LICENSE)、[许可说明（LICENSING.md）](LICENSING.md) 与 [第三方声明（THIRD_PARTY_NOTICES.md）](THIRD_PARTY_NOTICES.md)。
