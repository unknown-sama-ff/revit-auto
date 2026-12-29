# revit-auto 可复现评测与 Schema Token 账本报告

- 生成时间（UTC）：`2026-12-29T08:00:21.242Z`
- 运行环境：Node `v24.16.0` on `win32/x64`
- 评测题库：[`docs/benchmarks/cn-bim-30-tasks.json`](benchmarks/cn-bim-30-tasks.json)（共 **30** 题：离线契约 **17** 题 + Revit 实机 **13** 题）

## 1. MCP `tools/list` 防膨胀实测账本（实测标准 stdio 输出）

| 模式 / Profile | 暴露工具数 | 原始 JSON 字节 | 估算 Tokens (`ceil(B/4)`) | 相对全量直连压缩率 | 启动耗时 |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **local (Ollama/小模型极简)** | 11 | 6,153 B | 1,539 | -98.5% | 1128 ms |
| **facade (核心+按需代理)** | 18 | 28,135 B | 7,034 | -93.2% | 991 ms |
| **core (最小核心组)** | 18 | 28,135 B | 7,034 | -93.2% | 1356 ms |
| **mep_coord (机电管综专项)** | 50 | 91,245 B | 22,812 | -78.0% | 1041 ms |
| **audit_delivery (审计出图交付)** | 76 | 180,235 B | 45,059 | -56.6% | 1053 ms |
| **cad_modeling (看图建模专项)** | 58 | 122,981 B | 30,746 | -70.4% | 869 ms |
| **compact + full (全量工具防膨胀)** | 167 | 119,905 B | 29,977 | -71.2% | 895 ms |
| **direct + full (完整直连基线)** | 167 | 415,680 B | 103,920 | 基线 (0.0%) | 1266 ms |

> 说明：`local` 模式面向 Ollama `qwen3:8b` / DeepSeek 本地小模型及超低 Token 会话，仅暴露 11 个极简核心工具（支持 `revit_toolsets(action="search")` 中英双语检索 + `revit-custom://contract/tools/{name}` 按需读取完整 Schema + `revit_call_tool` 调用任意已授权工具），并自动开启紧凑只读响应；`compact + full` 保留全部工具直接可见同时压降 ~70% Schema Tokens。

## 2. 离线核心能力探针实测结果

| 探针 | 检查项 | 结果 | 耗时 | 实测证据 |
| :--- | :--- | :---: | ---: | :--- |
| P01 | Content-Safety Bidi/Zero-Width Neutralization + Bilingual Prompt-Injection Detection | PASS | 4 ms | `neutralized=1, suspected=4` |
| P02 | Durable Idempotency Ledger Crash Recovery (in_doubt) & Safe Replay | PASS | 14 ms | `inDoubtBlocked=true, resolvedState=resolved` |
| P03 | Chinese GB Building Code Tri-State Engine (GB 50096/55031/55019/50016) | PASS | 5 ms | `pass=4, fail=1, not_decidable=2` |
| P04 | Zero-COM Bidirectional XLSX Write + Backup + Append + Readback Verification | PASS | 35 ms | `rowsVerified=3, backupCreated=true` |
| P05 | Model Snapshot Diff + Quality Trend + Candidate Color Plan | PASS | 18 ms | `added=1, modified=1, warningDelta=-8` |

## 3. 30 项中国国标 BIM 评测题库分布

| 领域 | 题数 | 验证层级 |
| :--- | ---: | :--- |
| 安全护栏 | 5 | 离线契约 |
| 低Token与小模型 | 3 | 离线契约 |
| 中英双语兼容 | 1 | 离线契约 |
| CAD看图与核对 | 3 | 离线契约 |
| 建筑与细部深化 | 5 | Revit 实机 |
| 关系与几何实测 | 2 | Revit 实机 |
| 结构与配筋 | 2 | Revit 实机 |
| MEP管综深化 | 3 | Revit 实机 |
| 出图与合规 | 2 | Revit 实机 / 离线契约 |
| 算量与Excel | 2 | 离线契约 |
| 合模与交付 | 2 | 离线契约 |

## 4. 复现命令

```powershell
node scripts/benchmark-suite.mjs --write-report
dotnet run --project tests/CoreTests/CoreTests.csproj -c Release
npm --prefix mcp test
```
